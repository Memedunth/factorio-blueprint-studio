import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, LinearProductionSolver, createStampValidation, renderGridToAscii, rowLibrary } from '@fbs/engine';
import type { PlacedEntity, ProductionIntent } from '@fbs/ir';
import { inserterEndpoints, tileKey } from '../../packages/engine/src/grid/beltNetwork';
import { getEntityFootprint } from '../../packages/engine/src/grid/tileGrid';
import { emitBlueprint } from '../../packages/engine/src/rows/emit';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { buildRowProblem } from '../../packages/engine/src/rows/model';
import { rebuild } from '../../packages/engine/src/rows/replay';
import type { StoredPlacement } from '../../packages/engine/src/rows/replay';
import { checkSeamStructure, rowStripsOf, seamStructureClean } from '../../packages/engine/src/rows/seam';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';
import { withRate } from '../../tools/row-composer/src/gate/campaign';
import { candidateEntry } from '../../tools/row-composer/src/library';
import { DIRECT_CHAINS, PASSING_SHARES, problemFor, readPlacement, scenarioById } from '../../tools/row-composer/src/problem';
import { VANILLA_ROW_PROTOTYPES } from '../../tools/row-composer/src/prototypes';

/**
 * Direct insertion chain 3:2 without beacons (`chains` in `buildRowProblem`). Three cable machines and two circuit
 * machines stand `C|G|C|G|C` (C cable, G circuit), with inserters between all neighbours; the middle cable machine
 * feeds both circuit machines. A chain is enabled only by a record (`StoredPlacement.chains`): without it the problem
 * is unchanged. The chain length is set by the planned load of the circuit machines: at 3.75/s three circuit machines
 * and four cable ones become one 4:3 chain.
 */

const catalog = new VanillaCatalog();
const relaxed = 'ec3.75-yellow-compact';
const intentAt = (rate: number): ProductionIntent => ({
  layoutMode: 'compact-factory', targets: [{ itemId: 'electronic-circuit', ratePerSecond: rate }], options: OPTION_SETS.yellow
});
const solve = (intent: ProductionIntent) => new LinearProductionSolver().solve(intent, catalog);
const recipesOf = (problem: ReturnType<typeof buildRowProblem>, machines: readonly number[]) => machines.map((machine) => problem.machines[machine]!.kind.recipeId);

describe('Direct insertion chain 3:2', () => {
  it('by record the chain gives 3 cable and 2 circuit machines C|G|C|G|C; without a record the problem has no direct insertion', async () => {
    const intent = intentAt(3);
    const graph = await solve(intent);
    const chained = buildRowProblem(graph, intent, catalog, VANILLA_ROW_PROTOTYPES, true, 1, new Map(), undefined, ['copper-cable']);
    const chains = chained.units.filter(({ direct }) => direct);
    expect(chains).toHaveLength(1);
    const [chain] = chains;
    expect(recipesOf(chained, chain!.machines)).toEqual(['copper-cable', 'electronic-circuit', 'copper-cable', 'electronic-circuit', 'copper-cable']);
    expect(chain!.machines.map((machine) => chained.machines[machine]!.dx)).toEqual([0, 4, 8, 12, 16]);
    expect(chain!.width).toBe(19);
    expect(chain!.direct).toEqual({ prototypeId: VANILLA_ROW_PROTOTYPES.bulkArm, count: 1 });
    const count = (problem: typeof chained, recipeId: string) => problem.machines.filter(({ kind }) => kind.recipeId === recipeId).length;
    expect(['iron-plate', 'copper-plate', 'copper-cable', 'electronic-circuit'].map((recipe) => count(chained, recipe))).toEqual([5, 8, 3, 2]);
    // Cable does not travel on a belt: no network carries the chain item.
    expect(chained.nets.some(({ itemId }) => itemId === 'copper-cable')).toBe(false);

    const plain = buildRowProblem(graph, intent, catalog, VANILLA_ROW_PROTOTYPES, true, 1);
    expect(plain.units.some(({ direct }) => direct)).toBe(false);
    expect(plain.nets.some(({ itemId }) => itemId === 'copper-cable')).toBe(true);
    expect(buildRowProblem(graph, intent, catalog, VANILLA_ROW_PROTOTYPES, true, 1, new Map(), undefined, [])).toEqual(plain);
  });

  it('chains are split into triples C|G|C|G|C and C|G|C by the rule (m + 1) · 3 ≥ m · 4.5', async () => {
    const intent = intentAt(7.5);
    const problem = buildRowProblem(await solve(intent), intent, catalog, VANILLA_ROW_PROTOTYPES, true, 1, new Map(), undefined, ['copper-cable']);
    const chains = problem.units.filter(({ direct }) => direct).map(({ machines }) => recipesOf(problem, machines).length);
    expect(chains.sort()).toEqual([3, 5, 5]);
    // Chain modules (copper over one lane) split the ready circuits too; the total product flow stays planned.
    const products = problem.nets.filter(({ itemId }) => itemId === 'electronic-circuit');
    expect(products.length).toBeGreaterThan(1);
    expect(products.reduce((sum, { rate }) => sum + rate, 0)).toBeCloseTo(7.5, 9);
  });

  it('at 3.75/s the circuit machines are 83 % loaded, so one chain holds three circuit and four cable machines', async () => {
    const intent = intentAt(3.75);
    const problem = buildRowProblem(await solve(intent), intent, catalog, VANILLA_ROW_PROTOTYPES, true, 1, new Map(), undefined, ['copper-cable']);
    const count = (recipeId: string) => problem.machines.filter(({ kind }) => kind.recipeId === recipeId).length;
    expect(['iron-plate', 'copper-plate', 'copper-cable', 'electronic-circuit'].map(count)).toEqual([6, 9, 4, 3]);
    expect(problem.machines).toHaveLength(22);
    const chains = problem.units.filter(({ direct }) => direct);
    expect(chains).toHaveLength(1);
    expect(recipesOf(problem, chains[0]!.machines)).toEqual(['copper-cable', 'electronic-circuit', 'copper-cable', 'electronic-circuit', 'copper-cable', 'electronic-circuit', 'copper-cable']);
    expect(chains[0]!.width).toBe(27);
  });

  it('an item that goes to several consumers or has no producer gives no chain', async () => {
    const intent = intentAt(3);
    const graph = await solve(intent);
    for (const itemId of ['iron-plate', 'iron-ore']) {
      expect(() => buildRowProblem(graph, intent, catalog, VANILLA_ROW_PROTOTYPES, true, 1, new Map(), undefined, [itemId])).toThrow(/direct chain/);
    }
  });

  it.each([
    ['ec3-yellow-compact', 4, [1, 1, 2]],
    [relaxed, 6, [1, 1, 2, 2]]
  ] as const)('%s: the recorded placement has no validator errors, every inserter takes from a cable machine into a circuit machine, the codec is lossless', async (id, arms, armsPerCable) => {
    const stored = readPlacement(id)!;
    expect(stored.chains).toEqual([...DIRECT_CHAINS[id]!]);
    const problem = await problemFor(scenarioById(id), catalog, stored.share, stored.orePorts);
    const { placement, routing } = rebuild(stored, problem, catalog);
    const blueprint = emitBlueprint(problem, placement, routing, catalog, id);
    const ascii = renderGridToAscii(blueprint, catalog);
    expect(createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error'), ascii).toEqual([]);
    expect(blueprint.width * blueprint.height, ascii).toBe(stored.area);

    const tiles = new Map<string, PlacedEntity>();
    for (const entity of blueprint.entities) {
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) tiles.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
    }
    const machineIds = new Set(blueprint.entities.filter(({ recipeId }) => recipeId).map(({ id: entity }) => entity));
    const direct = blueprint.entities.filter((entity) => {
      if (catalog.getEntity(entity.prototypeId).category !== 'inserter') return false;
      const [pickup, drop] = inserterEndpoints(entity, tiles);
      return !!pickup && !!drop && machineIds.has(pickup.id) && machineIds.has(drop.id);
    });
    expect(direct, ascii).toHaveLength(arms);
    for (const arm of direct) {
      const [pickup, drop] = inserterEndpoints(arm, tiles);
      expect([pickup!.recipeId, drop!.recipeId], `${arm.tx},${arm.ty}\n${ascii}`).toEqual(['copper-cable', 'electronic-circuit']);
    }
    // The middle cable machines give to both neighbouring circuit machines: two inserters take from one machine.
    const sources = direct.map((arm) => inserterEndpoints(arm, tiles)[0]!.id);
    expect([...new Set(sources)].map((source) => sources.filter((other) => other === source).length).sort()).toEqual(armsPerCable);

    const codec = new BlueprintCodec();
    const spatial = exportable(blueprint, catalog);
    const decoded = codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog);
    const shape = (entities: typeof spatial.entities) => entities.map(({ prototypeId, tx, ty, dir, recipeId }) => `${prototypeId} ${tx},${ty} ${dir} ${recipeId ?? ''}`).sort();
    expect(shape(decoded.entities)).toEqual(shape(spatial.entities));
  });

  it(`${relaxed}: the placement fits only with relaxed \`passing\`, and no other record has it`, async () => {
    const stored = readPlacement(relaxed)!;
    expect(stored.passing).toBe(1.5);
    const problem = await problemFor(scenarioById(relaxed), catalog, stored.share, stored.orePorts);
    expect(rebuild(stored, problem, catalog).routing.feasible).toBe(true);
    const { passing: _passing, ...strict } = stored;
    expect(rebuild(strict, problem, catalog).routing.feasible).toBe(false);

    const folder = new URL('../../tools/row-composer/placements/', import.meta.url);
    const shares = readdirSync(folder).filter((name) => !name.endsWith('.factory.json')).flatMap((name) => {
      const { scenario, passing } = JSON.parse(readFileSync(new URL(name, folder), 'utf8')) as StoredPlacement;
      return passing === undefined ? [] : [[scenario, passing]];
    });
    expect(Object.fromEntries(shares)).toEqual(PASSING_SHARES);
  });

  it(`${relaxed}: a copy and dense stacks up to 15/s are the same bytes, seams clean, 0 errors`, async () => {
    const entry = await candidateEntry({ scenario: relaxed, kind: 'whole' }, catalog);
    const unit = workshopUnits({ ...rowLibrary, entries: [entry] })[0]!;
    const codec = new BlueprintCodec();
    for (const [copies, size, entities, sha256] of [
      [1, [32, 14], 238, '5b363d0bd49f30ce793c4ba2fdeae3f1c3f89e39d668c480bc22d471d3f4d0e3'],
      [2, [32, 28], 476, '21c29ec3c635d651704d6e03a01d591807a09af2f403000e575c75f4bd097a0e'],
      [3, [32, 42], 714, 'b3271c004aadea57b59ee0179bb42d3f02c4bf371a9118b4cefeda2fc19e78e6'],
      [4, [32, 56], 952, '9008d58f8282a73272615784f052c581cc11dfeae4d1c5661078260add950f9e']
    ] as const) {
      const { blueprint, groupOfBlock } = assembleWorkshops(Array(copies).fill(unit), withRate(unit, copies * unit.rate), catalog, rowLibrary.prototypes, true);
      const ascii = renderGridToAscii(blueprint, catalog);
      expect([blueprint.width, blueprint.height], ascii).toEqual(size);
      expect(blueprint.entities, ascii).toHaveLength(entities);
      expect(createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error'), ascii).toEqual([]);
      const strips = rowStripsOf(blueprint, groupOfBlock);
      expect(strips).toHaveLength(copies);
      if (copies > 1) expect(seamStructureClean(checkSeamStructure(blueprint, strips, catalog)), ascii).toBe(true);
      expect(createHash('sha256').update(codec.encode(exportable(blueprint, catalog), catalog)).digest('hex')).toBe(sha256);
    }
  });
});
