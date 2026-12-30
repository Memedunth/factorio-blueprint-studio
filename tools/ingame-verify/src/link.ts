import { balancerLayout, balancerSupportsTier } from '@fbs/data';
import type { BalancerDesign } from '@fbs/data';
import { BlueprintCodec } from '@fbs/engine';
import type { BeltTier, BlockPort, ExportArtifact, IGameDataCatalog, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { standBalancers } from './balancerDesigns.js';
import { JobBuildError } from './job.js';
import type { FactoryLinks, PortAddress } from './job.js';

/**
 * Linked modules: several blueprints in one game whose ports are joined, as in a factory. The belt between ports is
 * replaced by the game's linked belt (`control.lua`), and an M → N split by a balancer (`balancerDesigns.ts`) placed as
 * a separate blueprint. So lanes, jams and flow splitting are real; only the belt length between modules is made up.
 */
export interface LinkedFactory {
  artifact: ExportArtifact;
  links: FactoryLinks;
  /** What is linked to what, for the report. */
  notes: string[];
}

type Block = ExportArtifact['blocks'][number];
type Port = PortAddress & { rate: number };

const tiers: readonly BeltTier[] = ['yellow', 'red', 'blue'];
const epsilon = 1e-6;

const total = (ports: readonly Port[]) => ports.reduce((sum, { rate }) => sum + rate, 0);

class FactoryBuilder {
  readonly blocks: Array<Omit<Block, 'blueprintString'>> = [];
  readonly belts: Array<{ from: PortAddress; to: PortAddress }> = [];
  readonly fluids: Array<{ resource: string; ports: PortAddress[]; free?: PortAddress }> = [];
  readonly notes: string[] = [];

  constructor(private readonly catalog: IGameDataCatalog) {}

  beltsFor(rate: number, capacity: number): number {
    return Math.max(1, Math.ceil(rate / capacity - epsilon));
  }

  /**
   * Joins ports `from` with ports `to`. `supply` and `drain` are extra flow from and to outside: the design gets free
   * ports for it, as many belts as this rate needs on the tier of the ports.
   */
  join(resource: string, capacity: number, from: readonly Port[], to: readonly Port[], supply = 0, drain = 0): void {
    const inputs = from.length + (supply > epsilon ? this.beltsFor(supply, capacity) : 0);
    const outputs = to.length + (drain > epsilon ? this.beltsFor(drain, capacity) : 0);
    if (from.length === 1 && to.length === 1 && inputs === 1 && outputs === 1) {
      this.belts.push({ from: from[0]!, to: to[0]! });
      return;
    }
    const portTier = tiers.find((tier) => Math.abs(this.catalog.getBeltThroughput(tier) - capacity) < epsilon);
    if (!portTier) throw new JobBuildError(`Link ${resource}: no belt for ${capacity}/s`);
    const tierOf = (design: BalancerDesign) => tiers.slice(tiers.indexOf(portTier)).find((tier) => balancerSupportsTier(design, tier));
    const rank = (design: BalancerDesign) => tiers.indexOf(tierOf(design)!) * 2 + (design.throughputUnlimited ? 0 : 1);
    const [design] = standBalancers.filter((candidate) => candidate.inputs === inputs && candidate.outputs === outputs && tierOf(candidate))
      .sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
    if (!design) throw new JobBuildError(`Link ${resource}: no balancer ${inputs} → ${outputs}; the full set exists only locally, tools/ingame-verify/README.md`);
    const tier = tierOf(design)!;
    const blockId = `joint-${this.blocks.length + 1}-${resource}`;
    const layout = balancerLayout(design, tier, this.catalog, resource);
    const ins = layout.ports!.filter(({ direction }) => direction === 'in');
    const outs = layout.ports!.filter(({ direction }) => direction === 'out');
    const rates = new Map<string, number>([
      ...ins.map(({ id }, index) => [id, from[index]?.rate ?? supply / (inputs - from.length)] as const),
      ...outs.map(({ id }, index) => [id, to[index]?.rate ?? drain / (outputs - to.length)] as const)
    ]);
    const label = `Link ${resource} ${inputs} → ${outputs} (${design.id}, ${tier})`;
    this.blocks.push({
      blockId, label,
      spatial: { ...layout, id: blockId, label, ports: layout.ports!.map((port): BlockPort => ({ ...port, ratePerSecond: rates.get(port.id)! })) }
    });
    from.forEach((port, index) => this.belts.push({ from: port, to: { block: blockId, port: ins[index]!.id } }));
    to.forEach((port, index) => this.belts.push({ from: { block: blockId, port: outs[index]!.id }, to: port }));
    this.notes.push(`${label}: ${from.length} module ports and ${inputs - from.length} external → ${to.length} module ports and ${outputs - to.length} external`);
  }

  /** A 1 → 1 lane balancer at a producer port: returns its output, to be used instead of the port. */
  balanceLanes(resource: string, capacity: number, port: Port): Port {
    const portTier = tiers.find((tier) => Math.abs(this.catalog.getBeltThroughput(tier) - capacity) < epsilon);
    const design = standBalancers.find(({ inputs, outputs, laneBalancer }) => inputs === 1 && outputs === 1 && laneBalancer);
    if (!portTier || !design) throw new JobBuildError(`Link ${resource}: no lane balancer for ${capacity}/s; the full set exists only locally, tools/ingame-verify/README.md`);
    const layout = balancerLayout(design, portTier, this.catalog, resource);
    const blockId = `lanes-${this.blocks.length + 1}-${resource}`;
    const label = `Lane balancer ${resource} (${design.id}, ${portTier})`;
    const id = (direction: BlockPort['direction']) => layout.ports!.find((candidate) => candidate.direction === direction)!.id;
    this.blocks.push({ blockId, label, spatial: { ...layout, id: blockId, label, ports: layout.ports!.map((item) => ({ ...item, ratePerSecond: port.rate })) } });
    this.belts.push({ from: port, to: { block: blockId, port: id('in') } });
    this.notes.push(`${label}: after port ${port.block}/${port.port}, plan ${port.rate.toFixed(3)}/s`);
    return { block: blockId, port: id('out'), rate: port.rate };
  }

  /** Fluid ports become one segment; `free` — the port through which the stand fills or drains it. */
  joinFluid(resource: string, ports: readonly Port[], free?: Port): void {
    if (ports.length < 2) return;
    this.fluids.push({ resource, ports: [...ports], ...(free && { free }) });
    this.notes.push(`Pipe ${resource}: ${ports.length} ports in one segment`);
  }

  build(label: string): LinkedFactory {
    const codec = new BlueprintCodec();
    const spatials = this.blocks.map(({ spatial }) => spatial);
    return {
      artifact: {
        mode: 'blueprint-book', blueprintString: codec.encodeBook(label, spatials, this.catalog),
        blocks: this.blocks.map((block) => ({ ...block, blueprintString: '' }))
      },
      links: { belts: this.belts, fluids: this.fluids },
      notes: this.notes
    };
  }
}

/**
 * `copies` identical copies of one blueprint on shared belts: every module port in all copies is fed by one group of
 * belts through an M → N balancer, and copy outputs merge the same way. As many belts as the plan of all copies needs.
 */
export function linkCopies(
  artifact: ExportArtifact,
  fallbackProduction: readonly ProductionNode[],
  copies: number,
  catalog: IGameDataCatalog
): LinkedFactory {
  const [module] = artifact.blocks;
  if (!module || artifact.blocks.length !== 1) throw new JobBuildError('Module copies: a scenario with one blueprint is needed (a book is linked by --linked book)');
  const builder = new FactoryBuilder(catalog);
  const production = module.spatial.production?.length ? module.spatial.production : fallbackProduction;
  const ids = Array.from({ length: copies }, (_, index) => `${module.blockId}#${index + 1}`);
  const modulePorts = module.spatial.ports ?? [];
  // The fluid of all copies is filled or drained by the group's first port, so its plan is the plan of all copies.
  const fluidScale = (copy: number, port: BlockPort) => port.kind === 'fluid' && copy === 0 ? copies : 1;
  ids.forEach((blockId, copy) => {
    const ports = modulePorts.map((port) => ({ ...port, ratePerSecond: port.ratePerSecond * fluidScale(copy, port) }));
    const label = `${module.label}, copy ${copy + 1}`;
    builder.blocks.push({ blockId, label, spatial: { ...module.spatial, id: blockId, label, ports, production } satisfies SpatialBlueprintIR });
  });
  for (const port of modulePorts) {
    const ports = ids.map((block): Port => ({ block, port: port.id, rate: port.ratePerSecond }));
    if (port.kind === 'fluid') builder.joinFluid(port.resourceId, ports, ports[0]);
    else if (port.direction === 'in') builder.join(port.resourceId, port.capacity, [], ports, total(ports));
    else builder.join(port.resourceId, port.capacity, ports, [], 0, total(ports));
  }
  return builder.build(`${module.label} ×${copies}`);
}

/**
 * A book assembled into a factory: every item one block produces and another consumes goes from producer ports to
 * consumer ports. Ports of one item in one block are fed by one belt if their plan fits on it (as a player builds); the
 * rest is split by a balancer. Block inserters put everything on one lane and splitters do not swap lanes: `balanceLanes`
 * puts a lane balancer at every producer port if at least one consumer belt plans over one lane. Raw materials reach each port from its own source, final products go to sinks.
 */
export function linkBook(artifact: ExportArtifact, catalog: IGameDataCatalog, balanceLanes = false): LinkedFactory {
  if (artifact.blocks.length < 2) throw new JobBuildError('Linked book: the scenario has fewer than two blueprints (module copies are set by --linked <N>)');
  const builder = new FactoryBuilder(catalog);
  builder.blocks.push(...artifact.blocks.map(({ blockId, label, spatial }) => ({ blockId, label, spatial })));
  interface Flow { resource: string; kind: BlockPort['kind']; capacity: number; from: Port[]; to: Port[] }
  const flows = new Map<string, Flow>();
  for (const { blockId, spatial } of artifact.blocks) {
    for (const { id, resourceId, kind, capacity, direction, ratePerSecond } of spatial.ports ?? []) {
      const flow = flows.get(resourceId) ?? { resource: resourceId, kind, capacity, from: [], to: [] };
      (direction === 'out' ? flow.from : flow.to).push({ block: blockId, port: id, rate: ratePerSecond });
      flows.set(resourceId, flow);
    }
  }
  for (const { resource, kind, capacity, from: producers, to } of flows.values()) {
    if (!producers.length || !to.length) continue;
    const surplus = total(producers) - total(to);
    const mismatch = Math.abs(surplus) > 1e-3 * total(producers);
    // An intermediate item may also be a final target: the surplus goes to a free port, else the target had no sink or verdict.
    const drain = mismatch ? Math.max(0, surplus) : 0;
    if (mismatch) {
      builder.notes.push(`${resource}: port plans do not add up — blocks give out ${total(producers).toFixed(3)}/s, consume ${total(to).toFixed(3)}/s`);
    }
    if (kind === 'fluid') {
      builder.joinFluid(resource, [...producers, ...to]);
      continue;
    }
    const branches: Port[] = [];
    const bundles: Array<{ ports: Port[]; branch: number }> = [];
    for (const block of new Set(to.map((port) => port.block))) {
      const ports = to.filter((port) => port.block === block);
      if (ports.length > 1 && total(ports) <= capacity + epsilon) {
        bundles.push({ ports, branch: branches.length });
        branches.push({ block: '', port: '', rate: total(ports) });
      } else branches.push(...ports);
    }
    const from = balanceLanes && branches.some(({ rate }) => rate > capacity / 2 + epsilon)
      ? producers.map((port) => builder.balanceLanes(resource, capacity, port))
      : producers;
    // One belt from a single port to a single block: the split stands right at the producer port.
    if (from.length === 1 && branches.length === 1 && bundles.length === 1 && !drain) {
      builder.join(resource, capacity, from, bundles[0]!.ports);
      continue;
    }
    for (const { ports, branch } of bundles) {
      const before = builder.blocks.length;
      builder.join(resource, capacity, [{ block: '', port: '', rate: total(ports) }], ports);
      // The split input is fed by the main link, so it lays the belt to it.
      const { blockId, spatial } = builder.blocks[before]!;
      const pending = builder.belts.findIndex(({ from: source }) => source.block === '');
      builder.belts.splice(pending, 1);
      branches[branch] = { block: blockId, port: spatial.ports!.find(({ direction }) => direction === 'in')!.id, rate: total(ports) };
    }
    builder.join(resource, capacity, from, branches, 0, drain);
  }
  return builder.build('Linked book');
}
