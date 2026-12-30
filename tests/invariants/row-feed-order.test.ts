import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, renderGridToAscii, rowLibrary } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import { emitBlueprint } from '../../packages/engine/src/rows/emit';
import { exportable } from '../../packages/engine/src/rows/exportable';
import type { RowProblem } from '../../packages/engine/src/rows/model';
import { rebuild } from '../../packages/engine/src/rows/replay';
import type { StoredPlacement } from '../../packages/engine/src/rows/replay';
import type { Routing } from '../../packages/engine/src/rows/route';
import { checkSeamStructure, rowStripsOf, seamStructureClean } from '../../packages/engine/src/rows/seam';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { withRate } from '../../tools/row-composer/src/gate/campaign';
import { candidateEntry } from '../../tools/row-composer/src/library';
import { partitionOf, problemFor, readPlacement, scenarioById, splitId } from '../../tools/row-composer/src/problem';

/**
 * Order of machines along a belt. The stand showed that a placement that is right by flows may starve because of who
 * stands first on the belt. The test pins the order only for the named placements: it is not a validator rule, since
 * other proven workshops may have a different order and pass the stand.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();

async function layoutOf(id: string, change: (stored: StoredPlacement) => void = () => undefined) {
  const stored = structuredClone(readPlacement(id)!);
  change(stored);
  const { scenario, workshop } = splitId(id);
  const problem = await problemFor(scenario, catalog, stored.share, stored.orePorts, workshop);
  const { placement, routing } = rebuild(stored, problem, catalog);
  expect(routing.feasible, id).toBe(true);
  const blueprint = emitBlueprint(problem, placement, routing, catalog, id);
  const ascii = renderGridToAscii(blueprint, catalog);
  return { stored, problem, routing, blueprint, ascii };
}

/** Machines of the network with role `role` in the order in which the belt passes them. */
function alongBelt(problem: RowProblem, routing: Routing, net: number, role: 'in' | 'out'): number[] {
  const x = (machine: number) => routing.geometry.machines[machine]!.x;
  return routing.nets.find((routed) => routed.net === net)!.segments
    .flatMap(({ arms, dir }) => [...arms].sort((a, b) => dir * (x(a.machine) - x(b.machine))).map(({ machine }) => machine))
    .filter((machine) => problem.machines[machine]!.kind.solids.some((pin) => pin.net === net && pin.role === role));
}

const recipesAlong = (problem: RowProblem, routing: Routing, net: number, role: 'in' | 'out') =>
  alongBelt(problem, routing, net, role).map((machine) => problem.machines[machine]!.kind.recipeId);

/**
 * How many items/s the producers of `itemId` take from shared raw material belts when the first one on every output belt
 * works at full rate and the last one only tops up the network plan. This is how the queue behaves on the stand: in a
 * pair of cable machines the first is loaded at 100 %, the second at 50 %. Compared with the planned flow of these belts.
 */
function greedyDraw(problem: RowProblem, routing: Routing, itemId: string): Array<{ net: number; draw: number; plan: number }> {
  const draws = new Map<number, number>();
  for (const net of problem.nets.filter((candidate) => candidate.itemId === itemId)) {
    let left = net.rate;
    for (const machine of alongBelt(problem, routing, net.id, 'out')) {
      const { solids } = problem.machines[machine]!.kind;
      const { full } = solids.find((pin) => pin.net === net.id && pin.role === 'out')!;
      const made = Math.min(full, left);
      left -= made;
      for (const pin of solids.filter(({ role }) => role === 'in')) draws.set(pin.net, (draws.get(pin.net) ?? 0) + made / full * pin.full);
    }
    expect(left, `${itemId} net ${net.id}`).toBeLessThan(1e-6);
  }
  return [...draws].sort(([a], [b]) => a - b).map(([net, draw]) => ({ net, draw, plan: problem.nets[net]!.rate }));
}

/** All poles are one network by copper wires. */
function wireNetworks({ entities, powerConnections = [] }: WiredBlueprint): number {
  const root = new Map(entities.filter(({ prototypeId }) => prototypeId === rowLibrary.prototypes.pole).map(({ id }) => [id, id]));
  const find = (id: number): number => (root.get(id) === id ? id : find(root.get(id)!));
  for (const [a, b] of powerConnections) if (root.has(a) && root.has(b)) root.set(find(a), find(b));
  return [...root.keys()].filter((id) => root.get(id) === id).length;
}

function checkBlueprint(blueprint: WiredBlueprint, ascii: string) {
  expect(createStampValidation().run(blueprint, catalog), ascii).toEqual([]);
  expect(wireNetworks(blueprint)).toBe(1);
  const exported = exportable(blueprint, catalog);
  const decoded = codec.fromDto(codec.decode(codec.encode(exported, catalog)), catalog);
  const shape = (entities: WiredBlueprint['entities']) => entities.map(({ prototypeId, tx, ty, dir, undergroundType, recipeId }) =>
    [prototypeId, tx, ty, dir, undergroundType, recipeId].join(' ')).sort();
  expect(shape(decoded.entities)).toEqual(shape(exported.entities));
}

/** A candidate without stand proof: one copy and a stack of copies with clean seams. */
async function checkCandidate(id: string, sizes: ReadonlyArray<{ copies: number; width: number; height: number; entities: number }>) {
  const entry = await candidateEntry({ scenario: id, kind: 'stack' }, catalog);
  const unit = workshopUnits({ ...rowLibrary, entries: [entry] }).find((found) => found.id === id)!;
  for (const { copies, ...size } of sizes) {
    const built = assembleWorkshops(Array(copies).fill(unit), withRate(unit, copies * unit.rate), catalog, rowLibrary.prototypes, false);
    const { blueprint } = built;
    const ascii = renderGridToAscii(blueprint, catalog);
    if (copies === 1) console.log(`${id}\n${ascii}`);
    expect({ width: blueprint.width, height: blueprint.height, entities: blueprint.entities.length }, ascii).toEqual(size);
    expect(built.composed?.limiters.missed).toBe(0);
    const strips = rowStripsOf(blueprint, built.groupOfBlock);
    expect(strips).toHaveLength(copies);
    expect(seamStructureClean(checkSeamStructure(blueprint, strips, catalog))).toBe(true);
    checkBlueprint(blueprint, ascii);
  }
}

describe('Order of machines along a belt', () => {
  it('military: the only copper furnace stands first on the coal belt', async () => {
    // The copper furnace needs the least coal; standing last it got only the leftover, and ammunition came out in waves.
    const { problem, routing, blueprint, ascii } = await layoutOf('military-pack-yellow-compact--piercing-rounds-magazine');
    console.log(ascii);
    checkBlueprint(blueprint, ascii);
    const [coal, ...others] = problem.nets.filter(({ itemId, partner }) => itemId === 'coal' || partner === 'coal');
    expect(others).toEqual([]);
    const order = recipesAlong(problem, routing, coal!.id, 'in');
    expect(order.filter((recipe) => recipe === 'copper-plate')).toHaveLength(1);
    expect(order[0], ascii).toBe('copper-plate');
    expect(order).toHaveLength(problem.machines.filter(({ kind }) => kind.isFurnace).length);
  });

  it('PU: the first cable machines of the pairs take copper evenly from both belts', async () => {
    // With the first machines of all four pairs on one copper belt it was 6/s against 5/s from eight furnaces, and the last
    // circuit got 89 % of the cable. On the stand that gave PU output −2.7 %.
    const id = 'pu0.25-yellow-compact--electronic-circuit';
    const { problem, routing, blueprint, ascii } = await layoutOf(id);
    console.log(ascii);
    checkBlueprint(blueprint, ascii);
    expect({ width: blueprint.width, height: blueprint.height, entities: blueprint.entities.length }).toEqual({ width: 27, height: 15, entities: 182 });
    const draws = greedyDraw(problem, routing, 'copper-cable');
    expect(draws).toHaveLength(2);
    for (const { net, draw, plan } of draws) expect(draw, `net ${net}\n${ascii}`).toBeLessThanOrEqual(plan + 1e-6);

    const old = await layoutOf(id, ({ placement }) => {
      placement.rows[0] = [0, 1, 2, 3, 4, 5, 6, 7];
      placement.gaps = [0, 0, 1, 0, 1, 0, 1, 0, 4, 4, 0, 4];
    });
    const worst = greedyDraw(old.problem, old.routing, 'copper-cable').map(({ draw }) => draw).sort((a, b) => a - b);
    expect(worst[0]).toBeCloseTo(3, 6);
    expect(worst[1]).toBeCloseTo(6, 6);
  });

  it('PU: on the shared circuit belt the AC stand before PU, because PU waits for AC', async () => {
    const { problem, routing, blueprint, ascii } = await layoutOf('pu0.25-yellow-compact--processing-unit');
    console.log(ascii);
    checkBlueprint(blueprint, ascii);
    const outputs = new Map(problem.production.map(({ recipeId, outputs: made }) => [recipeId, made.map(({ itemId }) => itemId)]));
    const needs = new Map(problem.production.map(({ recipeId, inputs }) => [recipeId, inputs.map(({ itemId }) => itemId)]));
    const feeds = (maker: string, user: string) => outputs.get(maker)!.some((itemId) => needs.get(user)!.includes(itemId));
    let shared = 0;
    for (const net of problem.nets.filter(({ isFluid }) => !isFluid)) {
      const order = recipesAlong(problem, routing, net.id, 'in');
      order.forEach((user, at) => {
        for (const later of order.slice(at + 1)) {
          if (later === user) continue;
          expect(feeds(later, user), `${net.itemId}: ${user} before ${later}\n${ascii}`).toBe(false);
          if (feeds(user, later)) shared++;
        }
      });
    }
    // 4 AC × 4 PU on the electronic circuit belt.
    expect(shared).toBe(16);
  });

  it('military: the candidate in 1 and 2 copies is 24×50 and 24×100 without errors', async () => {
    await checkCandidate('military-pack-yellow-compact', [
      { copies: 1, width: 24, height: 50, entities: 542 },
      { copies: 2, width: 24, height: 100, entities: 1084 }
    ]);
  }, 60_000);

  it('PU: the iron furnace for the acid shares the coal belt with the copper furnaces and stands first on it', async () => {
    // A separate furnace had its own port for 0.0006 coal/s: a piece once per ~1780 s gave 28 plates at once, the acid ran
    // out, and PU stopped until the next piece (stand probe at 0.15625/s: 147, 93, 48 per 600 s).
    const id = 'pu0.25-yellow-compact';
    const partition = (await partitionOf(scenarioById(id), catalog))!;
    expect(partition.workshops.map((workshop) => workshop.id).sort()).toEqual([
      'copper-plate--electronic-circuit', 'copper-plate-iron-plate--processing-unit', 'electronic-circuit', 'iron-plate--electronic-circuit', 'processing-unit'
    ]);
    const { problem, routing, blueprint, ascii } = await layoutOf(`${id}--copper-plate-iron-plate--processing-unit`);
    console.log(ascii);
    checkBlueprint(blueprint, ascii);
    const [coal, ...others] = problem.nets.filter(({ itemId, partner }) => itemId === 'coal' || partner === 'coal');
    expect(others).toEqual([]);
    expect(recipesAlong(problem, routing, coal!.id, 'in'), ascii).toEqual(['iron-plate', 'copper-plate', 'copper-plate']);
  });

  it('PU: the candidate in 1, 2 and 8 copies is 35×73, 35×146 and 35×584 without errors', async () => {
    await checkCandidate('pu0.25-yellow-compact', [
      { copies: 1, width: 35, height: 73, entities: 903 },
      { copies: 2, width: 35, height: 146, entities: 1806 },
      { copies: 8, width: 35, height: 584, entities: 7224 }
    ]);
  }, 60_000);
});
