import { balancerLayout, balancers as ownBalancers, balancerSupportsTier, loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import type { BalancerDesign } from '@fbs/data';
import { BlueprintCodec, createStampValidation, renderGridToAscii } from '@fbs/engine';
import type { BeltTier } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { hasLocalBalancers, standBalancers as balancers } from '../../tools/ingame-verify/src/balancerDesigns.js';

const catalog = new VanillaCatalog();
const tiers: BeltTier[] = ['yellow', 'red', 'blue'];
const steps = [[0, -1], [1, 0], [0, 1], [-1, 0]] as const;
const at = (tx: number, ty: number) => `${tx},${ty}`;

/**
 * A model independent of the engine: belt flow as fractions of its throughput, without lanes. A splitter divides the
 * input equally between connected outputs; the priority output first takes all it can hold; one closed by a filter gets
 * nothing. The outputs of a layout are free and one input is busy, so belts inside do not overflow and there is no back
 * pressure (`peak` checks this).
 */
function spread(design: BalancerDesign, input: number, supply: number) {
  interface Node { kind: number; dir: number; exit: boolean; targets: string[]; first: number; blocked: boolean; tiles: string[] }
  const nodes: Node[] = [];
  const byTile = new Map<string, Node>();
  const undergrounds = new Map(design.entities.filter(([kind]) => kind === 1).map((entity) => [at(entity[1]!, entity[2]!), entity]));
  for (const [kind, tx, ty, dir, first, second, blocked] of design.entities) {
    const [dx, dy] = steps[dir!]!;
    const tiles = kind === 2 ? (dir! % 2 ? [[tx!, ty!], [tx!, ty! + 1]] : [[tx!, ty!], [tx! + 1, ty!]]) : [[tx!, ty!]];
    let reach = 1;
    if (kind === 1 && !first) while (!(undergrounds.get(at(tx! + dx * reach, ty! + dy * reach))?.[3] === dir)) reach++;
    // Left side relative to the direction of travel: for N and E the smaller coordinate, for S and W the larger.
    const left = dir! < 2 ? 0 : 1;
    const node: Node = {
      kind: kind!, dir: dir!, exit: kind === 1 && Boolean(first),
      targets: tiles.map(([x, y]) => at(x! + dx * reach, y! + dy * reach)), tiles: tiles.map(([x, y]) => at(x!, y!)),
      first: kind === 2 && second ? (second === 1 ? left : 1 - left) : -1, blocked: Boolean(blocked)
    };
    nodes.push(node);
    for (const tile of node.tiles) byTile.set(tile, node);
  }
  const exits = new Map(design.out.map(([tx, ty, side]) => [at(tx! + steps[side!]![0], ty! + steps[side!]![1]), 0]));
  /** Whether a tile accepts flow in direction `from`: not head-on, into a splitter only from behind, into an underground exit from behind only from its entrance. */
  const accepts = (target: string, from: Node) => {
    const to = byTile.get(target);
    if (!to) return exits.has(target);
    if ((to.dir + 2) % 4 === from.dir) return false;
    if (to.kind === 2) return to.dir === from.dir;
    return !to.exit || to.dir !== from.dir || (from.kind === 1 && !from.exit);
  };
  let inflow = new Map<Node, number>();
  let peak = 0;
  const source = byTile.get(at(design.in[input]![0]!, design.in[input]![1]!))!;
  for (let round = 0; round < 40000; round++) {
    const next = new Map<Node, number>([[source, supply]]);
    for (const key of exits.keys()) exits.set(key, 0);
    peak = 0;
    for (const node of nodes) {
      const flow = inflow.get(node) ?? 0;
      const open = node.targets.map((target) => accepts(target, node));
      if (node.blocked) open[node.first] = false;
      const shares = node.targets.map((_, side) => open[side] ? flow / open.filter(Boolean).length : 0);
      if (node.first >= 0 && !node.blocked && open[0] && open[1]) {
        shares[node.first] = Math.min(1, flow);
        shares[1 - node.first] = flow - shares[node.first]!;
      }
      node.targets.forEach((target, side) => {
        const share = shares[side]!;
        if (!share) return;
        peak = Math.max(peak, share);
        const to = byTile.get(target);
        if (to) next.set(to, (next.get(to) ?? 0) + share);
        else if (exits.has(target)) exits.set(target, exits.get(target)! + share);
      });
    }
    const change = nodes.reduce((sum, node) => sum + Math.abs((next.get(node) ?? 0) - (inflow.get(node) ?? 0)), 0);
    inflow = next;
    if (change < 1e-12) break;
  }
  return { outputs: [...exits.values()], peak };
}

/**
 * The 1 → 1 layouts close one lane with a lone underground belt exit. This works in the game (the `balancers-*` stand
 * scenarios), but `BeltRoutingRule` requires a pair for every underground.
 */
const loneUndergrounds = new Set(['1-1-tu-lane', '1-1-tu-lane-alt']);

/** Without the local set (`tools/ingame-verify/README.md`) the designs from `packages/data` are checked. */
describe('belt balancers', () => {
  it('in the repository are our own designs only, and the search says how it found each of its own', () => {
    expect(new Set(ownBalancers.map(({ id }) => id)).size).toBe(ownBalancers.length);
    expect(ownBalancers.filter(({ found }) => !found).map(({ id }) => id)).toEqual(['1-2-tu', '2-1-tu']);
    for (const { id, inputs, outputs, throughputUnlimited, width, height, found, entities } of ownBalancers) {
      expect(id).toBe(`${inputs}-${outputs}${throughputUnlimited ? '-tu' : ''}`);
      if (!found) continue;
      expect(found).toMatchObject({ model: expect.stringMatching(/^balancers-\d+$/), solver: expect.stringContaining('CP-SAT'), splitters: entities.filter(([kind]) => kind === 2).length });
      if (found.status === 'optimal') expect(found.areaBound).toBe(width * height);
      else expect(found.areaBound).toBeLessThan(width * height);
    }
  });

  it('fill their box from side to side and from end to end', () => {
    for (const { id, width, height, entities } of ownBalancers) {
      const tiles = entities.flatMap(([kind, x, y, dir]) => kind === 2 ? [[x!, y!], dir! % 2 ? [x!, y! + 1] : [x! + 1, y!]] : [[x!, y!]]);
      for (const [axis, size] of [[0, width], [1, height]] as const) {
        const line = tiles.map((tile) => tile[axis]!);
        expect([Math.min(...line), Math.max(...line)], id).toEqual([0, size - 1]);
      }
    }
  });

  it('cover every size up to eight belts, and a plain design is there only if it is smaller', () => {
    for (let inputs = 1; inputs <= 8; inputs++) for (let outputs = 1; outputs <= 8; outputs++) {
      const designs = ownBalancers.filter((design) => design.inputs === inputs && design.outputs === outputs);
      if (inputs === 1 && outputs === 1) expect(designs).toEqual([]);
      else expect(designs.length, `${inputs}-${outputs}`).toBeGreaterThan(0);
    }
    for (const plain of ownBalancers.filter(({ throughputUnlimited }) => !throughputUnlimited)) {
      const full = ownBalancers.find(({ id }) => id === `${plain.id}-tu`);
      if (full) expect(plain.width * plain.height, plain.id).toBeLessThan(full.width * full.height);
    }
  });

  it.runIf(hasLocalBalancers)('of the local set cover every pair 1…9 → 1…9, with unique ids', () => {
    const pairs = new Set(balancers.map(({ inputs, outputs }) => `${inputs}-${outputs}`));
    expect(pairs.size).toBe(81);
    expect(new Set(balancers.map(({ id }) => id)).size).toBe(balancers.length);
  });

  it('fit their declared slowest tier', () => {
    for (const design of balancers) {
      const tier = tiers.find((candidate) => balancerSupportsTier(design, candidate))!;
      expect(tier, design.id).toBe(design.minTier);
      if (tier !== 'yellow') expect(() => balancerLayout(design, 'yellow', catalog, 'iron-plate')).toThrow('needs underground belts');
    }
  });

  it.each(balancers)('$id: one input reaches every output in equal parts', (design) => {
    design.in.forEach((_, input) => {
      const { outputs, peak } = spread(design, input, 0.25);
      expect(peak).toBeLessThanOrEqual(1 + 1e-9);
      for (const flow of outputs) expect(flow).toBeCloseTo(0.25 / design.outputs, 6);
    });
  });

  it.each(balancers)('$id: valid on every supported tier and through the codec', (design) => {
    for (const tier of tiers.filter((candidate) => balancerSupportsTier(design, candidate))) {
      const layout = balancerLayout(design, tier, catalog, 'iron-plate');
      const errors = createStampValidation().run(layout, catalog).filter(({ severity }) => severity === 'error').map(({ code }) => code);
      expect([...new Set(errors)]).toEqual(loneUndergrounds.has(design.id) ? ['UNDERGROUND_BELT_PAIR'] : []);
      const codec = new BlueprintCodec();
      const string = codec.encode(layout, catalog);
      expect(codec.encode({ ...codec.fromDto(codec.decode(string), catalog), label: layout.label }, catalog)).toBe(string);
    }
  });

  it('from the repository are valid on turbo belts, with no warning but the one about loops', async () => {
    const spaceAge = await loadSpaceAgeCatalog();
    for (const design of ownBalancers) for (const [tier, source] of [['yellow', catalog], ['turbo', spaceAge]] as const) {
      const issues = createStampValidation().run(balancerLayout(design, tier, source, 'iron-plate'), source);
      expect(issues.filter(({ code }) => code !== 'LANE_CYCLE'), `${design.id}, ${tier}`).toEqual([]);
    }
  });

  it.each(['1-2-tu', '2-1-tu', '4-4', '4-4-tu'])('%s: layout', (id) => {
    const design = balancers.find((candidate) => candidate.id === id)!;
    expect(`\n${renderGridToAscii(balancerLayout(design, 'red', catalog, 'iron-plate'), catalog)}\n`).toMatchSnapshot();
  });
});
