import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, LinearProductionSolver, createStampValidation, renderGridToAscii, rowLibrary } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import type { WiredBlueprint } from '../../packages/engine/src/codec/blueprintCodec';
import { spatialMachineEffects } from '../../packages/engine/src/productionEffects';
import { EmitError, emitBlueprint } from '../../packages/engine/src/rows/emit';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { arrangeFactory } from '../../packages/engine/src/rows/columns';
import { composeFactory } from '../../packages/engine/src/rows/factory';
import { buildRowProblem } from '../../packages/engine/src/rows/model';
import type { BeaconRowOptions } from '../../packages/engine/src/rows/model';
import { packPlacement, packSelection, portPlanOf, reachOf, rebuild, workshopGraph } from '../../packages/engine/src/rows/replay';
import type { RowPartition, StoredPlacement } from '../../packages/engine/src/rows/replay';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';
import { candidateDirectory, denseIntent, readDense } from '../../tools/row-composer/src/dense';
import { searchJoint } from '../../tools/row-composer/src/joint';
import { mergeWorkshops } from '../../tools/row-composer/src/partition';
import { VANILLA_ROW_PROTOTYPES } from '../../tools/row-composer/src/prototypes';

/** Beacon rows between machine rows (`BeaconRowOptions`): an offline search found the placement, here it is reproduced and checked. */

const catalog = new VanillaCatalog();
const stored = JSON.parse(readFileSync(new URL('../fixtures/rows/beacon-rows.json', import.meta.url), 'utf8')) as Record<'iron30' | 'steel5', StoredPlacement>
  & Record<'production' | 'processing' | 'utility', Record<string, StoredPlacement>>
  & { chemical: { partition: RowPartition; placements: Record<string, StoredPlacement> } };
const intentOf = (itemId: string, ratePerSecond: number): ProductionIntent => ({ layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }], options: OPTION_SETS.red });
const problemOf = async (itemId: string, rate: number, bands?: BeaconRowOptions, orePorts = 1) => {
  const intent = intentOf(itemId, rate);
  return buildRowProblem(await new LinearProductionSolver().solve(intent, catalog), intent, catalog, VANILLA_ROW_PROTOTYPES, true, orePorts, new Map(), undefined, [], bands);
};
const errorsOf = (blueprint: WiredBlueprint) => createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error');
const seenBy = (blueprint: WiredBlueprint) => {
  const effectsAt = spatialMachineEffects(blueprint, catalog);
  return blueprint.entities.filter(({ recipeId }) => recipeId).map((entity) => effectsAt(entity).beaconCount);
};
const count = (blueprint: WiredBlueprint, prototypeId: string) => blueprint.entities.filter((entity) => entity.prototypeId === prototypeId).length;

describe('Beacon rows between machine rows', () => {
  it.each([
    ['iron-plate', 30, 'iron30', { width: 32, height: 13, machines: 10, beacons: 20, needs: 5 }],
    ['steel-plate', 5, 'steel5', { width: 38, height: 17, machines: 21, beacons: 12, needs: 3 }]
  ] as const)('%s %d/s: a whole factory without errors, every machine sees the needed beacons', async (itemId, rate, key, expected) => {
    const record = stored[key];
    const problem = await problemOf(itemId, rate, record.beacons, record.orePorts);
    const { placement, routing } = rebuild(record, problem, catalog);
    const blueprint = emitBlueprint(problem, placement, routing, catalog, key);
    const seen = seenBy(blueprint);
    expect({ width: blueprint.width, height: blueprint.height, machines: seen.length, beacons: count(blueprint, VANILLA_ROW_PROTOTYPES.beacon), needs: Math.min(...seen) }).toEqual(expected);
    expect(errorsOf(blueprint)).toEqual([]);
    const codec = new BlueprintCodec();
    const ready = exportable(blueprint, catalog);
    const decoded = codec.fromDto(codec.decode(codec.encode(ready, catalog)), catalog);
    expect(decoded.entities.map(({ prototypeId, tx, ty, dir }) => `${prototypeId}@${tx},${ty}${dir}`).sort())
      .toEqual(ready.entities.map(({ prototypeId, tx, ty, dir }) => `${prototypeId}@${tx},${ty}${dir}`).sort());
    // A reproduced record packs into the same record.
    expect(packPlacement(placement)).toEqual(record.placement);
  });

  it('geometry: beacons tight against each other, at most two tiles between them and the machines', async () => {
    const record = stored.iron30;
    const problem = await problemOf('iron-plate', 30, record.beacons, record.orePorts);
    const { placement, routing } = rebuild(record, problem, catalog);
    const rows = renderGridToAscii(emitBlueprint(problem, placement, routing, catalog, 'iron30'), catalog).split('\n').filter(Boolean);
    expect(rows.map((row) => (/B{30}/.test(row) ? 'B' : /F{30}/.test(row) ? 'F' : '-')).join('')).toBe('BBB--FFF--BBB');
  });

  it('a pair of links: two belts merge at the workshop edge, the consumer takes both items with one inserter', async () => {
    const id = 'dense-production1-red';
    const { request, partition } = readDense(id);
    const intent = denseIntent(request);
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    const workshop = partition.workshops.find(({ shares }) => shares[request.itemId])!;
    const record = JSON.parse(readFileSync(path.join(candidateDirectory, `${id}--${workshop.id}.json`), 'utf8')) as StoredPlacement;
    const build = (beacons: BeaconRowOptions) => buildRowProblem(workshopGraph(graph, workshop), intent, catalog, VANILLA_ROW_PROTOTYPES, true, 1, new Map(), portPlanOf(partition, workshop.id), [], beacons);
    const items = record.beacons!.paired![0]!;
    const problem = build(record.beacons!);
    const pair = problem.nets.find(({ fromOutside, partner }) => fromOutside && partner !== undefined)!;
    expect([pair.itemId, pair.partner].sort()).toEqual([...items].sort());
    expect(problem.machines.some(({ kind }) => kind.solids.some(({ net, flows }) => net === pair.id && flows.every((flow) => flow > 0)))).toBe(true);
    const { placement, routing } = rebuild(record, problem, catalog);
    const { ports } = emitBlueprint(problem, placement, routing, catalog, id);
    // Both ports stand on the edge one tile apart: between them is a merge.
    const [a, b] = items.map((item) => ports!.find(({ resourceId, side }) => resourceId === item && side === 'W')!);
    expect(Math.abs(a!.ty - b!.ty)).toBe(2);
    expect(() => build({ ...record.beacons!, paired: [[items[0], items[0]]] })).toThrow('Cannot pair');
  });

  it('`spare`: a machine that has enough beacons right next to it gets one more', async () => {
    const beaconsOf = async (spare?: number) => (await problemOf('utility-science-pack', 1, { needs: 4, least: true, ...(spare && { spare }) }))
      .production.find(({ recipeId }) => recipeId === 'electronic-circuit')!;
    const [tight, calm] = [await beaconsOf(), await beaconsOf(0.08)];
    expect(tight.ceilMachineCount).toBe(calm.ceilMachineCount);
    expect(tight.exactMachineCount * 1.08).toBeGreaterThan(tight.ceilMachineCount);
    expect(calm.exactMachineCount * 1.08).toBeLessThanOrEqual(calm.ceilMachineCount);
    expect(calm.beaconCount).toBeGreaterThan(tight.beaconCount!);
  });

  it('composing refuses if a machine sees fewer beacons than planned', async () => {
    const record = stored.iron30;
    const problem = await problemOf('iron-plate', 30, record.beacons, record.orePorts);
    const { placement, routing } = rebuild(record, problem, catalog);
    const bare = { ...routing, geometry: { ...routing.geometry, beacons: [] } };
    expect(() => emitBlueprint(problem, placement, bare, catalog, 'bare')).toThrow(EmitError);
  });

  it('the disabled mode does not change the problem', async () => {
    const plain = await problemOf('steel-plate', 5);
    expect(plain.beaconRows).toBeUndefined();
    expect(plain.machines.every(({ kind }) => !('beacons' in kind))).toBe(true);
    const bands = await problemOf('steel-plate', 5, { needs: 6 });
    expect(bands.machines.length).toBeLessThanOrEqual(plain.machines.length * 0.52);
  });

  it('the search is deterministic and composes a small factory by the pattern', async () => {
    const problem = await problemOf('iron-plate', 10, { needs: 4 });
    const run = () => {
      const { placement, routing, selection } = searchJoint(problem, reachOf(problem, catalog), { steps: 3000, minRows: 1, maxRows: 1, pattern: 'BMB', seed: 1 });
      return { feasible: routing.feasible, placement: packPlacement(placement), joint: packSelection(selection) };
    };
    const first = run();
    expect(first.feasible).toBe(true);
    expect(run()).toEqual(first);
  });

  it.each([
    ['production-pack-red-compact', 'production-science-pack', 1, stored.production, [28, 99, 58]],
    ['pu2-red-compact-d1', 'processing-unit', 2, stored.processing, [39, 81, 52]]
  ] as const)('%s: workshops with beacon rows are composed with the recorded workshops of the factory', async (id, itemId, rate, placements, size) => {
    const { workshops, partition } = rowLibrary.entries.find((entry) => entry.id === id)!;
    const intent = intentOf(itemId, rate);
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    const recorded = Object.fromEntries(workshops.map(({ id: workshop, placement }) => [workshop, placement]));
    const { blueprint } = composeFactory({
      graph, intent, catalog, prototypes: VANILLA_ROW_PROTOTYPES, partition: partition!, placements: { ...recorded, ...placements }, label: id
    }, undefined, 1);
    expect([blueprint.width, blueprint.height, seenBy(blueprint).length]).toEqual(size);
    expect(errorsOf(blueprint)).toEqual([]);
  });

  it('utility sets: small smelting workshops merged into two, the rest as recorded', async () => {
    const intent = intentOf('utility-science-pack', 1);
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    const entry = rowLibrary.entries.find(({ id }) => id === 'utility-pack-red-compact')!;
    const recorded = entry.workshops.map(({ id, placement }) => [id, placement] as const);
    const partition = mergeWorkshops(mergeWorkshops(entry.partition!,
      ['engine-unit', 'copper-plate--flying-robot-frame', 'steel-plate--flying-robot-frame', 'iron-plate--flying-robot-frame'], 'small'),
    ['copper-plate--utility-science-pack', 'steel-plate--utility-science-pack'], 'plates');
    const { blueprint } = composeFactory({
      graph, intent, catalog, prototypes: VANILLA_ROW_PROTOTYPES, partition, placements: { ...Object.fromEntries(recorded), ...stored.utility }, label: 'utility'
    }, undefined, 1);
    expect([blueprint.width, blueprint.height, seenBy(blueprint).length]).toEqual([38, 110, 46]);
    expect(errorsOf(blueprint)).toEqual([]);
    // The same workshops in two columns around the trunk.
    const columns = arrangeFactory({
      graph, intent, catalog, prototypes: VANILLA_ROW_PROTOTYPES, partition, placements: { ...Object.fromEntries(recorded), ...stored.utility }, label: 'utility'
    }, [{ type: 'utility', workshops: partition.workshops.map(({ id }) => id) }], ({ blueprint: own }) => !errorsOf(own).length);
    expect([columns!.blueprint.width, columns!.blueprint.height, seenBy(columns!.blueprint).length]).toEqual([69, 56, 46]);
    expect(errorsOf(columns!.blueprint)).toEqual([]);
  });

  it('a fast circuit machine takes cable directly, not the furnaces', async () => {
    const problem = await problemOf('electronic-circuit', 10, { needs: 4 });
    const pairs = problem.units.filter(({ direct }) => direct).map(({ machines }) => machines.map((id) => problem.machines[id]!.kind.recipeId));
    expect(pairs).toEqual([['copper-cable', 'electronic-circuit']]);
    expect(problem.nets.filter(({ rate }) => !rate)).toEqual([]);
  });

  it('chemical science: an engine workshop under a beacon row and a chemistry workshop of the old look', async () => {
    const intent = intentOf('chemical-science-pack', 1);
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    const { blueprint } = composeFactory({ graph, intent, catalog, prototypes: VANILLA_ROW_PROTOTYPES, ...stored.chemical, label: 'chemical' }, undefined, 1);
    expect([blueprint.width, blueprint.height, seenBy(blueprint).length]).toEqual([26, 46, 23]);
    expect(errorsOf(blueprint)).toEqual([]);
  });
});
