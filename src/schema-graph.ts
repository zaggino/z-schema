import type { JsonSchemaInternal } from './json-schema-versions.js';

import { AT_DATA, AT_MAP, AT_SCHEMA, walkPosition } from './json-schema.js';
import { isObject } from './utils/what-is.js';
import { getDynamicRefAnchorName, RECURSIVE_ANCHOR, walkLegacyRef } from './validation/ref.js';

/**
 * Marks the subschemas of a compiled schema where reusing a result within one validation can pay off.
 *
 * Edges are applicator keywords and resolved references. A node is marked when two or more edges from inside its own
 * reference cycle lead to it: the cycle leaves the data nesting unbounded, and the second edge is a merge point where
 * two branches can ask the same question of the same data value. When the paths from the root to the nodes far
 * outnumber the nodes, every node with two or more incoming edges is marked, in a cycle or not.
 *
 * The mark is `'objects'` where only results for objects and arrays are reused. The result for a primitive is cheap to
 * compute again, and an enclosing object that is reused already limits how often it is asked for. The mark is `'all'`,
 * which adds primitives, when the same rules hold over the edges that stay on one data value (`allOf`, `$ref` and the
 * like, but not `items` or `properties`).
 *
 * A `$recursiveRef` or `$dynamicRef` can move to another anchor at run time, so it gets an edge to every anchor of its
 * name. The edges go through one placeholder node per name, which keeps their number linear.
 *
 * Marks only choose where reuse is attempted. A missing mark loses some reuse and an extra mark costs one lookup. Both
 * leave validity unchanged, and error details too as long as the detail budget of the validation is not used up.
 */

/** Edges between the schema objects reachable from a root. */
interface Graph {
  readonly nodes: JsonSchemaInternal[];
  readonly edges: number[][];
  /** The edges whose target checks the same data value as their source. */
  readonly inPlaceEdges: number[][];
  /** Whether the node is the root or the target of an edge that moves to another data value. */
  readonly entered: boolean[];
  /** The placeholder nodes of the anchor names, filled only when the graph was built with `anchors`. */
  readonly hubs: Map<string, number>;
  /** Whether some reference can move to another anchor at run time. */
  readonly movable: boolean;
}

// The root is the first node that is visited.
const ROOT = 0;

const IN_PLACE_KEYWORDS: ReadonlySet<string> = new Set([
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'dependencies',
  'dependentSchemas',
]);

// Up to this many paths per node the visits of one value stay linear in the schema size, so lookups would only cost
// time.
const SHARED_PATH_FACTOR = 16;

// Keeps the path sums exact integers.
const MAX_PATHS = 2 ** 40;

const REF_TARGET_KEYS = ['__$refResolved', '__$recursiveRefResolved', '__$dynamicRefResolved'] as const;

/** The anchor names under which the references of `node` look for another target at run time. */
function movableNames(node: JsonSchemaInternal): string[] {
  const names: string[] = [];
  const recursive: unknown = node.__$recursiveRefResolved;
  if (isObject(recursive) && recursive.$recursiveAnchor === true) {
    names.push(RECURSIVE_ANCHOR);
  }
  const dynamic: unknown = node.__$dynamicRefResolved;
  if (isObject(dynamic) && node.$dynamicRef) {
    const name = getDynamicRefAnchorName(node.$dynamicRef);
    if (name !== undefined && dynamic.$dynamicAnchor === name) {
      names.push(name);
    }
  }
  return names;
}

/**
 * @param legacyRefs - Whether a `$ref` hides its siblings and is followed straight to the end of its chain.
 * @param anchors - Whether to add the edges to run-time targets. An anchor can sit in a definition that no edge leads
 * to, so this also visits all definitions.
 */
function collectGraph(root: JsonSchemaInternal, legacyRefs: boolean, anchors: boolean): Graph {
  const index = new Map<object, number>();
  const nodes: JsonSchemaInternal[] = [];
  const edges: number[][] = [];
  const inPlaceEdges: number[][] = [];
  const entered: boolean[] = [];
  const pending: number[] = [];
  const hubs = new Map<string, number>();
  let movable = false;

  const visit = (node: JsonSchemaInternal): number => {
    const known = index.get(node);
    if (known !== undefined) {
      return known;
    }
    const id = nodes.length;
    index.set(node, id);
    nodes.push(node);
    edges.push([]);
    inPlaceEdges.push([]);
    entered.push(false);
    pending.push(id);
    return id;
  };
  const link = (from: number, child: unknown, inPlace: boolean): void => {
    if (isObject(child)) {
      const to = visit(child);
      edges[from].push(to);
      if (inPlace) {
        inPlaceEdges[from].push(to);
      } else {
        entered[to] = true;
      }
    }
  };

  const hubOf = (name: string): number => {
    let hub = hubs.get(name);
    if (hub === undefined) {
      hub = visit({});
      hubs.set(name, hub);
    }
    return hub;
  };

  visit(root);
  entered[ROOT] = true;
  while (pending.length > 0) {
    const from = pending.pop()!;
    const schema = nodes[from];
    if (legacyRefs && schema.$ref) {
      const target = walkLegacyRef(schema);
      if (target !== schema) {
        link(from, target, true);
        continue;
      }
      // a node that references itself, or nothing, is validated by its other keywords
    }
    const node = schema as Record<string, unknown>;
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const value = node[key];
      if (key === '$defs' || key === 'definitions') {
        if (anchors && isObject(value)) {
          const names = Object.keys(value);
          for (let j = 0; j < names.length; j++) {
            const definition: unknown = value[names[j]];
            if (isObject(definition)) {
              visit(definition);
            }
          }
        }
        continue;
      }
      const position = walkPosition(AT_SCHEMA, key, value);
      if (position === AT_DATA) {
        continue;
      }
      const inPlace = IN_PLACE_KEYWORDS.has(key);
      if (position === AT_MAP) {
        if (isObject(value)) {
          const names = Object.keys(value);
          for (let j = 0; j < names.length; j++) {
            link(from, value[names[j]], inPlace);
          }
        }
      } else if (Array.isArray(value)) {
        for (let j = 0; j < value.length; j++) {
          link(from, value[j], inPlace);
        }
      } else {
        link(from, value, inPlace);
      }
    }
    for (let i = 0; i < REF_TARGET_KEYS.length; i++) {
      link(from, node[REF_TARGET_KEYS[i]], true);
    }
    const names = movableNames(schema);
    movable ||= names.length > 0;
    if (anchors) {
      for (let i = 0; i < names.length; i++) {
        link(from, nodes[hubOf(names[i])], true);
      }
      if (schema.$recursiveAnchor === true) {
        link(hubOf(RECURSIVE_ANCHOR), schema, true);
      }
      if (schema.$dynamicAnchor) {
        link(hubOf(schema.$dynamicAnchor), schema, true);
      }
      if (isObject(schema.__$resourceRoot)) {
        visit(schema.__$resourceRoot);
      }
    }
  }
  return { nodes, edges, inPlaceEdges, entered, hubs, movable };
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

/** How many edges lead to each node. */
function inDegrees(edges: number[][]): number[] {
  const degrees: number[] = Array.from<number>({ length: edges.length }).fill(0);
  for (let from = 0; from < edges.length; from++) {
    const out = edges[from];
    for (let j = 0; j < out.length; j++) {
      degrees[out[j]]++;
    }
  }
  return degrees;
}

/**
 * Whether the paths from the start nodes outnumber the nodes they reach by more than `SHARED_PATH_FACTOR`, counting
 * every path inside a cycle as one.
 */
function pathsMultiply(edges: number[][], component: number[], isStart: (node: number) => boolean): boolean {
  const order = Array.from(edges, (_out, i) => i);
  const paths: number[] = Array.from<number>({ length: edges.length }).fill(0);
  for (let i = 0; i < order.length; i++) {
    if (isStart(i)) {
      paths[component[i]] = 1;
    }
  }
  // a component is numbered after all components it reaches, so descending numbers are a topological order
  order.sort((a, b) => component[b] - component[a]);
  let total = 0;
  let reached = 0;
  for (let i = 0; i < order.length; i++) {
    const from = order[i];
    const own = component[from];
    if (paths[own] === 0) {
      continue;
    }
    total += paths[own];
    reached++;
    const out = edges[from];
    for (let j = 0; j < out.length; j++) {
      const to = component[out[j]];
      if (to !== own) {
        paths[to] = Math.min(paths[to] + paths[own], MAX_PATHS);
      }
    }
  }
  return total > SHARED_PATH_FACTOR * reached;
}

/** Tells for every node whether several paths over `edges` meet at it often enough for reuse to pay off. */
function mergePoints(edges: number[][], isStart: (node: number) => boolean): boolean[] {
  const degree = inDegrees(edges);
  // without a node that two edges lead to there is nothing to mark, whatever the number of paths
  if (!degree.some((count) => count >= 2)) {
    return degree.map(() => false);
  }
  const component = stronglyConnected(edges);
  const cycleEdges = edges.map((out, from) => out.filter((to) => component[to] === component[from]));
  const cycleDegree = inDegrees(cycleEdges);
  const shared = pathsMultiply(edges, component, isStart);
  return degree.map((count, i) => cycleDegree[i] >= 2 || (shared && count >= 2));
}

function mark(root: JsonSchemaInternal, node: JsonSchemaInternal, reuse: JsonSchemaInternal['__$repeated']): void {
  if (reuse === undefined) {
    return;
  }
  root.__$hasRepeated = true;
  // a node can belong to several roots: keep the wider mark
  if (node.__$repeated !== 'all') {
    node.__$repeated = reuse;
  }
}

function collectFormats(root: JsonSchemaInternal, nodes: JsonSchemaInternal[]): void {
  let formats: Set<string> | undefined;
  for (let i = 0; i < nodes.length; i++) {
    const format: unknown = nodes[i].format;
    if (typeof format === 'string') {
      formats ??= new Set();
      formats.add(format);
    }
  }
  if (formats !== undefined) {
    root.__$formats = Array.from(formats);
  }
}

/**
 * Sets `__$repeated` on the subschemas reachable from `root` where reuse can pay off (see the module comment). Runs once
 * per root object: the root carries `__$graphMarked` afterwards. Iterative, so a deep schema cannot overflow the stack.
 * @param root - A compiled schema whose references are resolved.
 * @param legacyRefs - Whether the draft follows a `$ref` straight to its final target, where the mark is read.
 */
export function markRepeatedNodes(root: JsonSchemaInternal | boolean, legacyRefs: boolean): void {
  if (!isObject(root) || root.__$graphMarked === true) {
    return;
  }
  root.__$graphMarked = true;
  let graph = collectGraph(root, legacyRefs, false);
  if (graph.movable) {
    graph = collectGraph(root, legacyRefs, true);
  }
  const { nodes, edges, inPlaceEdges, entered, hubs, movable } = graph;
  if (movable) {
    root.__$movable = true;
  }
  collectFormats(root, nodes);
  const repeated = mergePoints(edges, (node) => node === ROOT);
  const inPlace = mergePoints(inPlaceEdges, (node) => entered[node]);
  const reuseOf = (id: number): JsonSchemaInternal['__$repeated'] => {
    if (inPlace[id]) {
      return 'all';
    }
    return repeated[id] ? 'objects' : undefined;
  };
  for (let i = 0; i < nodes.length; i++) {
    mark(root, nodes[i], reuseOf(i));
  }
  // paths that meet at a placeholder meet at each of its anchors
  for (const hub of hubs.values()) {
    const targets = edges[hub];
    for (let i = 0; i < targets.length; i++) {
      mark(root, nodes[targets[i]], reuseOf(hub));
    }
  }
}
