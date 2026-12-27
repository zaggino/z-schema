import type { JsonSchemaInternal } from './json-schema-versions.js';

import { AT_DATA, AT_MAP, AT_SCHEMA, walkPosition } from './json-schema.js';
import { isObject } from './utils/what-is.js';

/**
 * Marks the subschemas of a compiled schema where reusing a result within one validation can pay off.
 *
 * Edges are applicator keywords and resolved references. A node is marked when two or more edges from inside its own
 * reference cycle lead to it: the cycle leaves the data nesting unbounded, and the second edge is a merge point where
 * two branches can ask the same question of the same data value. When the paths from the root to the nodes far
 * outnumber the nodes, every node with two or more incoming edges is marked, in a cycle or not.
 *
 * Marks only choose where reuse is attempted. Validation results never depend on them: a missing mark loses some
 * reuse and an extra mark costs one lookup, and both leave validity and error details unchanged.
 */

/** Edges between the schema objects reachable from a root. */
interface Graph {
  readonly nodes: JsonSchemaInternal[];
  readonly edges: number[][];
}

// Up to this many paths per node the visits of one value stay linear in the schema size, so lookups would only cost
// time.
const SHARED_PATH_FACTOR = 16;

// Keeps the path sums exact integers.
const MAX_PATHS = 2 ** 40;

const REF_TARGET_KEYS = ['__$refResolved', '__$recursiveRefResolved', '__$dynamicRefResolved'] as const;

function collectGraph(root: JsonSchemaInternal): Graph {
  const index = new Map<object, number>();
  const nodes: JsonSchemaInternal[] = [];
  const edges: number[][] = [];
  const pending: number[] = [];

  const visit = (node: JsonSchemaInternal): number => {
    const known = index.get(node);
    if (known !== undefined) {
      return known;
    }
    const id = nodes.length;
    index.set(node, id);
    nodes.push(node);
    edges.push([]);
    pending.push(id);
    return id;
  };
  const link = (from: number, child: unknown): void => {
    if (isObject(child)) {
      const to = visit(child);
      edges[from].push(to);
    }
  };

  visit(root);
  while (pending.length > 0) {
    const from = pending.pop()!;
    const node = nodes[from] as Record<string, unknown>;
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === '$defs' || key === 'definitions') {
        continue;
      }
      const value = node[key];
      const position = walkPosition(AT_SCHEMA, key, value);
      if (position === AT_DATA) {
        continue;
      }
      if (position === AT_MAP) {
        if (isObject(value)) {
          const names = Object.keys(value);
          for (let j = 0; j < names.length; j++) {
            link(from, value[names[j]]);
          }
        }
      } else if (Array.isArray(value)) {
        for (let j = 0; j < value.length; j++) {
          link(from, value[j]);
        }
      } else {
        link(from, value);
      }
    }
    for (let i = 0; i < REF_TARGET_KEYS.length; i++) {
      link(from, node[REF_TARGET_KEYS[i]]);
    }
  }
  return { nodes, edges };
}

/** Tarjan's algorithm without recursion. Returns the component number of every node. */
function stronglyConnected(edges: number[][]): number[] {
  const count = edges.length;
  const order: number[] = Array.from<number>({ length: count }).fill(-1);
  const low: number[] = Array.from<number>({ length: count });
  const onStack: boolean[] = Array.from<boolean>({ length: count }).fill(false);
  const component: number[] = Array.from<number>({ length: count }).fill(-1);
  let components = 0;
  const stack: number[] = [];
  const frameNode: number[] = [];
  const frameCursor: number[] = [];
  let counter = 0;

  for (let start = 0; start < count; start++) {
    if (order[start] !== -1) {
      continue;
    }
    order[start] = counter;
    low[start] = counter;
    counter++;
    stack.push(start);
    onStack[start] = true;
    frameNode.push(start);
    frameCursor.push(0);
    while (frameNode.length > 0) {
      const top = frameNode.length - 1;
      const node = frameNode[top];
      const cursor = frameCursor[top];
      if (cursor < edges[node].length) {
        frameCursor[top] = cursor + 1;
        const next = edges[node][cursor];
        if (order[next] === -1) {
          order[next] = counter;
          low[next] = counter;
          counter++;
          stack.push(next);
          onStack[next] = true;
          frameNode.push(next);
          frameCursor.push(0);
        } else if (onStack[next] && order[next] < low[node]) {
          low[node] = order[next];
        }
        continue;
      }
      if (low[node] === order[node]) {
        const id = components++;
        let member: number;
        do {
          member = stack.pop()!;
          onStack[member] = false;
          component[member] = id;
        } while (member !== node);
      }
      frameNode.pop();
      frameCursor.pop();
      if (frameNode.length > 0) {
        // indexed access instead of at(), which is slower on hot paths
        // oxlint-disable-next-line unicorn/prefer-at
        const parent = frameNode[frameNode.length - 1];
        if (low[node] < low[parent]) {
          low[parent] = low[node];
        }
      }
    }
  }
  return component;
}

/** The number of paths from the root to all nodes, counting every path inside a reference cycle as one. */
function countPaths(edges: number[][], component: number[]): number {
  // a component is numbered after all components it reaches, so descending numbers are a topological order
  const order = Array.from<number>({ length: edges.length });
  for (let i = 0; i < order.length; i++) {
    order[i] = i;
  }
  order.sort((a, b) => component[b] - component[a]);
  // the root is node 0, and its component reaches all others
  const paths: number[] = Array.from<number>({ length: component[0] + 1 }).fill(0);
  paths[component[0]] = 1;
  let total = 0;
  for (let i = 0; i < order.length; i++) {
    const from = order[i];
    const own = component[from];
    total += paths[own];
    const out = edges[from];
    for (let j = 0; j < out.length; j++) {
      const to = component[out[j]];
      if (to !== own) {
        paths[to] = Math.min(paths[to] + paths[own], MAX_PATHS);
      }
    }
  }
  return total;
}

/**
 * A legacy-draft `$ref` chain is followed to its final target, which is where the mark is read, so the targets along
 * the chain of a marked node are marked too.
 */
function markRefChain(node: JsonSchemaInternal): void {
  let current = node;
  while (current.$ref !== undefined) {
    const next = current.__$refResolved;
    if (!isObject(next) || next.__$repeated === true) {
      return;
    }
    next.__$repeated = true;
    current = next;
  }
}

/**
 * Sets `__$repeated` on the subschemas reachable from `root` where reuse can pay off (see the module comment). Runs
 * once per root object: the root carries `__$graphMarked` afterwards. Iterative, so a deep schema cannot overflow
 * the stack.
 * @param root - A compiled schema whose references are resolved.
 */
export function markRepeatedNodes(root: JsonSchemaInternal | boolean): void {
  if (!isObject(root) || root.__$graphMarked === true) {
    return;
  }
  const { nodes, edges } = collectGraph(root);
  const component = stronglyConnected(edges);
  const inDegree: number[] = Array.from<number>({ length: nodes.length }).fill(0);
  const cycleInDegree: number[] = Array.from<number>({ length: nodes.length }).fill(0);
  let merges = false;
  for (let from = 0; from < nodes.length; from++) {
    const out = edges[from];
    for (let j = 0; j < out.length; j++) {
      merges = ++inDegree[out[j]] >= 2 || merges;
      if (component[out[j]] === component[from]) {
        cycleInDegree[out[j]]++;
      }
    }
  }
  // without a node that two edges lead to there is nothing to mark, whatever the number of paths
  if (!merges) {
    root.__$graphMarked = true;
    return;
  }
  const shared = countPaths(edges, component) > SHARED_PATH_FACTOR * nodes.length;
  for (let i = 0; i < nodes.length; i++) {
    if (cycleInDegree[i] >= 2 || (shared && inDegree[i] >= 2)) {
      nodes[i].__$repeated = true;
    }
  }
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].__$repeated === true) {
      markRefChain(nodes[i]);
    }
  }
  root.__$graphMarked = true;
}
