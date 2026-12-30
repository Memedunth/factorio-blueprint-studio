import type { BlockPort, BlockSpec, SpatialBlueprintIR } from '@fbs/ir';
import { asCompactBlueprint } from './compactBlueprint.js';
import type { CompactBlueprint, RoutedFlow } from './compactBlueprint.js';

const epsilon = 1e-9;

/** Tag of a workshop block: its spatial is a composed `CompactBlueprint` that the top level unfolds. */
export const workshopTag = 'workshop';

export function workshopLayout(spec: BlockSpec, spatial: SpatialBlueprintIR): CompactBlueprint | undefined {
  return spec.tags.includes(workshopTag) ? asCompactBlueprint(spatial) : undefined;
}

/** A workshop placed by the top level: its composition, its position and the id prefix of its ports up there. */
export interface NestedPlacement {
  prefix: string;
  inner: CompactBlueprint;
  tx: number;
  ty: number;
}

const shift = (port: BlockPort, { tx, ty }: NestedPlacement): BlockPort => ({ ...port, tx: port.tx + tx, ty: port.ty + ty });

/**
 * Joins the top level's flows with the flows inside the workshops, so the composition lists only stamp ports and
 * factory ports. A top-level flow that starts or ends on a workshop's boundary port continues along the workshop's
 * own flows from or to that port; its rate is shared in proportion to those inner flows. Fluid groups that meet at a
 * workshop boundary port become one group without that port.
 */
export function joinNestedFlows(
  beltFlows: readonly RoutedFlow[], fluidGroups: readonly BlockPort[][], nested: readonly NestedPlacement[]
): { beltFlows: RoutedFlow[]; fluidGroups: BlockPort[][] } {
  const joined: RoutedFlow[] = [];
  const intoWorkshop = new Map<string, RoutedFlow[]>();
  const outOfWorkshop = new Map<string, RoutedFlow[]>();
  const boundary = new Map<string, string>();
  for (const placement of nested) {
    const { prefix, inner } = placement;
    const own = new Set(inner.ports.map(({ id }) => id));
    for (const id of own) boundary.set(`${prefix}${id}`, id);
    for (const { source, target, rate } of inner.composition.beltFlows) {
      const flow = { source: shift(source, placement), target: shift(target, placement), rate };
      const list = own.has(source.id) ? intoWorkshop.get(`${prefix}${source.id}`) ?? []
        : own.has(target.id) ? outOfWorkshop.get(`${prefix}${target.id}`) ?? [] : undefined;
      if (!list) joined.push(flow);
      else if (own.has(source.id)) intoWorkshop.set(`${prefix}${source.id}`, [...list, flow]);
      else outOfWorkshop.set(`${prefix}${target.id}`, [...list, flow]);
    }
  }
  for (const { source, target, rate } of beltFlows) {
    const from = outOfWorkshop.get(source.id)?.map((flow) => ({ port: flow.source, weight: flow.rate })) ?? [{ port: source, weight: rate }];
    const to = intoWorkshop.get(target.id)?.map((flow) => ({ port: flow.target, weight: flow.rate })) ?? [{ port: target, weight: rate }];
    const fromTotal = from.reduce((sum, { weight }) => sum + weight, 0);
    const toTotal = to.reduce((sum, { weight }) => sum + weight, 0);
    if (fromTotal <= epsilon || toTotal <= epsilon) continue;
    for (const a of from) for (const b of to) {
      const share = rate * (a.weight / fromTotal) * (b.weight / toTotal);
      if (share > epsilon) joined.push({ source: a.port, target: b.port, rate: share });
    }
  }

  const parent = new Map<string, string>();
  const ports = new Map<string, BlockPort>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  const add = (id: string, port: BlockPort) => {
    if (!parent.has(id)) parent.set(id, id);
    if (!boundary.has(id)) ports.set(id, port);
  };
  const unite = (group: ReadonlyArray<{ id: string; port: BlockPort }>) => {
    for (const { id, port } of group) add(id, port);
    for (const { id } of group.slice(1)) {
      const a = find(group[0]!.id);
      const b = find(id);
      if (a !== b) parent.set(b, a);
    }
  };
  for (const group of fluidGroups) unite(group.map((port) => ({ id: port.id, port })));
  for (const placement of nested) {
    const own = new Set(placement.inner.ports.map(({ id }) => id));
    for (const group of placement.inner.composition.fluidGroups) {
      unite(group.map((port) => ({ id: own.has(port.id) ? `${placement.prefix}${port.id}` : port.id, port: shift(port, placement) })));
    }
  }
  const groups = new Map<string, BlockPort[]>();
  for (const [id, port] of ports) {
    const root = find(id);
    const list = groups.get(root) ?? [];
    list.push(port);
    groups.set(root, list);
  }
  return { beltFlows: joined, fluidGroups: [...groups.values()].filter((group) => group.length >= 2) };
}
