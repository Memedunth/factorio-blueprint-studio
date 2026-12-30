import dagre from '@dagrejs/dagre';
import type { FactoryGraphView } from '@fbs/engine';

interface Point {
  x: number;
  y: number;
}

type GraphNode = FactoryGraphView['nodes'][number];
type GraphEdge = FactoryGraphView['edges'][number];

/** A larger graph of independent chains is drawn in parts: dagre on 846 nodes stalled the page for 10 s. */
const wholeGraphNodes = 150;
const nodeWidth = 224;
const nodeGap = 36;
const rankGap = 76;
const partGap = 72;

const sizeOf = ({ kind }: GraphNode) => ({ width: nodeWidth, height: kind === 'block' ? 154 : 94 });

/** dagre layout; node centres and edge points in the order of `nodes` and `edges`. */
function arrange(nodes: readonly GraphNode[], edges: readonly GraphEdge[], labelWidth: (edge: GraphEdge) => number) {
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: 'LR', ranksep: rankGap, nodesep: nodeGap, edgesep: 24 });
  for (const node of nodes) graph.setNode(node.id, sizeOf(node));
  for (const edge of edges) graph.setEdge(edge.source, edge.target, { width: labelWidth(edge), height: 24, labelpos: 'c' }, edge.id);
  // Dagre orders each rank using barycentric sweeps and reserves space for the edge labels.
  dagre.layout(graph);
  return {
    nodes: nodes.map(({ id }) => {
      const { x, y } = graph.node(id) as Point;
      return { x, y };
    }),
    edges: edges.map(({ source, target, id }) => {
      const { points, x, y } = graph.edge(source, target, id) as Point & { points: Point[] };
      return { points, x, y };
    })
  };
}

type Arrangement = ReturnType<typeof arrange>;

/** Blocks connected to each other other than through shared raw materials and targets, in graph order. */
function separateParts({ nodes, edges }: FactoryGraphView): GraphNode[][] {
  const blocks = nodes.filter(({ kind }) => kind === 'block');
  const parent = new Map(blocks.map(({ id }) => [id, id]));
  const root = (id: string): string => {
    let top = id;
    while (parent.get(top) !== top) top = parent.get(top)!;
    for (let at = id; at !== top;) {
      const next = parent.get(at)!;
      parent.set(at, top);
      at = next;
    }
    return top;
  };
  for (const { source, target } of edges) if (parent.has(source) && parent.has(target)) parent.set(root(target), root(source));
  const parts = new Map<string, GraphNode[]>();
  for (const block of blocks) {
    const key = root(block.id);
    const part = parts.get(key);
    if (part) part.push(block);
    else parts.set(key, [block]);
  }
  return [...parts.values()];
}

/**
 * A graph of independent parts (a factory of identical row groups): each part is laid out with its own raw materials and
 * targets, identical ones once, and the parts form a column. Raw materials and targets are shared, so they stand left and
 * right of it.
 */
function arrangeParts(factory: FactoryGraphView, parts: readonly GraphNode[][], labelWidth: (edge: GraphEdge) => number): Arrangement {
  const partOf = new Map(parts.flatMap((part, index) => part.map(({ id }) => [id, index] as const)));
  const edgesOf = parts.map((): GraphEdge[] => []);
  const direct: GraphEdge[] = [];
  for (const edge of factory.edges) {
    const index = partOf.get(edge.source) ?? partOf.get(edge.target);
    (index === undefined ? direct : edgesOf[index]!).push(edge);
  }
  const outer = factory.nodes.filter(({ kind }) => kind !== 'block');
  const centers = new Map<string, Point>();
  const drawn = new Map<string, Arrangement['edges'][number]>();
  const known = new Map<string, Arrangement>();
  let top = 0;
  let right = 0;
  // The raw material column starts at zero: a part whose blocks would run onto it is shifted right.
  const left = outer.some(({ kind }) => kind === 'input') ? nodeWidth + rankGap : 0;
  parts.forEach((part, index) => {
    const edges = edgesOf[index]!;
    const touched = new Set(edges.flatMap(({ source, target }) => [source, target]));
    const nodes = [...outer.filter(({ id }) => touched.has(id)), ...part];
    // Identical parts differ only in block IDs.
    const local = new Map(nodes.map(({ id }, at) => [id, partOf.has(id) ? String(at) : id]));
    const key = JSON.stringify([[...local.values()], edges.map((edge) => [local.get(edge.source), local.get(edge.target), labelWidth(edge)])]);
    let arrangement = known.get(key);
    if (!arrangement) known.set(key, arrangement = arrange(nodes, edges, labelWidth));
    const boxes = nodes.map((node, at) => ({ ...arrangement.nodes[at]!, ...sizeOf(node), block: node.kind === 'block' }));
    const blocks = boxes.filter(({ block }) => block);
    const start = Math.min(...boxes.map(({ y, height }) => y - height / 2));
    const shift = Math.max(0, left - Math.min(...blocks.map(({ x }) => x - nodeWidth / 2)));
    const move = ({ x, y }: Point): Point => ({ x: x + shift, y: y - start + top });
    nodes.forEach(({ id }, at) => {
      if (partOf.has(id)) centers.set(id, move(arrangement.nodes[at]!));
    });
    edges.forEach(({ id }, at) => {
      const { points, x, y } = arrangement.edges[at]!;
      drawn.set(id, { points: points.map(move), ...move({ x, y }) });
    });
    right = Math.max(right, ...boxes.map(({ x, block }) => x + shift + nodeWidth / 2 + (block ? rankGap + nodeWidth : 0)));
    top += Math.max(...boxes.map(({ y, height }) => y + height / 2)) - start + partGap;
  });

  // Shared nodes are spread over the height of the column of parts; a target is right of the widest part.
  for (const kind of ['input', 'output'] as const) {
    const column = outer.filter((node) => node.kind === kind);
    column.forEach((node, at) => {
      centers.set(node.id, { x: kind === 'input' ? nodeWidth / 2 : right - nodeWidth / 2, y: (top - partGap) * (at + 0.5) / column.length });
    });
  }
  for (const { source, target, id } of factory.edges) {
    const edge = drawn.get(id);
    if (!edge) continue;
    if (!partOf.has(source)) edge.points[0] = { x: centers.get(source)!.x + nodeWidth / 2, y: centers.get(source)!.y };
    if (!partOf.has(target)) edge.points[edge.points.length - 1] = { x: centers.get(target)!.x - nodeWidth / 2, y: centers.get(target)!.y };
  }
  for (const { source, target, id } of direct) {
    const from = centers.get(source)!;
    const to = centers.get(target)!;
    drawn.set(id, { points: [{ x: from.x + nodeWidth / 2, y: from.y }, { x: to.x - nodeWidth / 2, y: to.y }], x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 });
  }
  return { nodes: factory.nodes.map(({ id }) => centers.get(id)!), edges: factory.edges.map(({ id }) => drawn.get(id)!) };
}

/** `edgeLabel` labels a flow in the current language; the label length determines the space for it. */
export function layoutFactoryGraph(factory: FactoryGraphView, edgeLabel: (edge: FactoryGraphView['edges'][number]) => string) {
  const labels = new Map(factory.edges.map((edge) => [edge, edgeLabel(edge)]));
  const labelWidth = (edge: GraphEdge) => 8 * labels.get(edge)!.length + 16;
  const parts = factory.nodes.length > wholeGraphNodes ? separateParts(factory) : [];
  const { nodes, edges } = parts.length > 1 ? arrangeParts(factory, parts, labelWidth) : arrange(factory.nodes, factory.edges, labelWidth);
  return {
    nodes: factory.nodes.map((node, index) => {
      const { width, height } = sizeOf(node);
      const { x, y } = nodes[index]!;
      return { node, width, height, position: { x: x - width / 2, y: y - height / 2 } };
    }),
    edges: factory.edges.map((edge, index) => {
      const { points, x, y } = edges[index]!;
      return { edge, label: labels.get(edge)!, labelPosition: { x, y }, path: `M ${points.map((point) => `${point.x},${point.y}`).join(' L ')}` };
    })
  };
}
