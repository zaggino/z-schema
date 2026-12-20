import type { JsonSchemaInternal } from './json-schema-versions.js';

import { AT_DATA, AT_MAP, AT_SCHEMA, isInternalKey, NON_SCHEMA_KEYWORDS_SET, walkPosition } from './json-schema.js';

/**
 * Marks the subschemas of a compiled schema where reusing a result within one validation can pay off.
 *
 * A "repeated recursive subschema" is a schema object that two or more edges inside one reference cycle lead to
 * (edges are applicator keywords and resolved references). The cycle makes the data nesting unbounded, and the second
 * edge is a merge point where two branches can ask the same question of the same data value. A schema that is not
 * recursive, or is recursive along a single path, gets no mark, so the plain validation path pays nothing.
 *
 * Marks only choose where reuse is attempted. Validation results never depend on them: a missing mark loses some
 * reuse and an extra mark costs one lookup, and both leave validity and error details unchanged.
 */

/** Edges between the schema objects reachable from a root. */
interface Graph {
  readonly nodes: JsonSchemaInternal[];
  readonly edges: number[][];
}

const REF_TARGET_KEYS = ['__$refResolved', '__$recursiveRefResolved', '__$dynamicRefResolved'] as const;

function isSchemaObject(value: unknown): value is JsonSchemaInternal {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
    if (isSchemaObject(child)) {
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
      if (isInternalKey(key) || key === '$defs' || key === 'definitions' || NON_SCHEMA_KEYWORDS_SET.has(key)) {
        continue;
      }
      const value = node[key];
      const position = walkPosition(AT_SCHEMA, key, value);
      if (position === AT_DATA) {
        continue;
      }
      if (position === AT_MAP) {
        if (isSchemaObject(value)) {
          const names = Object.keys(value);
          for (let j = 0; j < names.length; j++) {
            link(from, (value as Record<string, unknown>)[names[j]]);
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

/**
 * Sets `__$repeated` on every repeated recursive subschema reachable from `root` (see the module comment). Runs
 * once per root object: the root carries `__$graphMarked` afterwards. Iterative, so a deep schema cannot overflow
 * the stack.
 * @param root - A compiled schema whose references are resolved.
 */
export function markRepeatedRecursiveNodes(root: JsonSchemaInternal | boolean): void {
  if (!isSchemaObject(root) || root.__$graphMarked === true) {
    return;
  }
  const { nodes, edges } = collectGraph(root);
  const component = stronglyConnected(edges);
  const cycleInDegree: number[] = Array.from<number>({ length: nodes.length }).fill(0);
  for (let from = 0; from < nodes.length; from++) {
    const out = edges[from];
    for (let j = 0; j < out.length; j++) {
      if (component[out[j]] === component[from]) {
        cycleInDegree[out[j]]++;
      }
    }
  }
  for (let i = 0; i < nodes.length; i++) {
    if (cycleInDegree[i] >= 2) {
      nodes[i].__$repeated = true;
    }
  }
  root.__$graphMarked = true;
}
