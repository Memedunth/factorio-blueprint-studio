import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, BlueprintValidationError, createStampValidation, EngineOrchestrator, engineString, LinearProductionSolver, renderGridToAscii, spatialMachineEffects
} from '@fbs/engine';
import { createRowFactoryStrategy, seamsForAdmission } from '../../packages/engine/src/rows/rowFactoryStrategy';
import type { WiredBlueprint } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { asCompactBlueprint } from '../../packages/engine/src/assemblers/compactBlueprint';
import { wirePoles } from '../../packages/engine/src/rows/emit';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { measureGap, probeGap } from '../../packages/engine/src/rows/factory';
import { provenSeams } from '../../packages/engine/src/rows/library/provenSeams';
import { verifiedRows } from '../../packages/engine/src/rows/library/verifiedRows';
import { relabel } from '../../packages/engine/src/rows/relabel';
import { checkSeamStructure, copyShapeHashes, rowStripsOf, seamStructureClean } from '../../packages/engine/src/rows/seam';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { planWorkshops, workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import type { WorkshopUnit } from '../../packages/engine/src/rows/workshopPlan';
import { stackedRowLibrary } from '../support/stackedRowLibrary';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';
import { scenarioById } from '../../tools/row-composer/src/problem';
import { standCase } from '../../tools/row-composer/src/gate/cases';
import type { P1cPredictions } from '../../tools/row-composer/src/gate/p1c';
import type { P3SeamsFile } from '../../tools/row-composer/src/gate/seams';
import { copyShape } from '../../tools/row-composer/src/gate/structure';

const catalog = new VanillaCatalog();
const solver = new LinearProductionSolver();
const codec = new BlueprintCodec();
const pipeline = createStampValidation();
const allUnits = workshopUnits(stackedRowLibrary);
const independentUnits = allUnits.filter((unit) => !unit.linkInputs.length);
const unitById = new Map(independentUnits.map((unit) => [unit.id, unit]));
const intentOf = (unit: WorkshopUnit): ProductionIntent => scenarioById(unit.source.entry.id).intent;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

const beaconCounts = (blueprint: WiredBlueprint) => {
  const effects = spatialMachineEffects(blueprint, catalog);
  const counts = new Set<number>();
  for (const entity of blueprint.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    if (prototype.moduleSlots && prototype.craftingSpeed) counts.add(effects(entity).beaconCount);
  }
  return [...counts];
};

const buildPair = (units: readonly WorkshopUnit[], packed: boolean) =>
  assembleWorkshops(units, intentOf(units[0]!), catalog, stackedRowLibrary.prototypes, packed);

function squeezeOutGap(blueprint: WiredBlueprint, groupOfBlock: ReadonlyMap<string, number>): { blueprint: WiredBlueprint; gap: number; strips: ReturnType<typeof rowStripsOf> } {
  const strips = rowStripsOf(blueprint, groupOfBlock);
  const gap = strips[1]!.top - strips[0]!.bottom;
  const cut = strips[0]!.bottom;
  const move = (y: number) => (y >= cut + gap ? y - gap : y);
  const compact = structuredClone(asCompactBlueprint(blueprint)!);
  compact.entities = compact.entities.filter((entity) => !(entity.ty >= cut && entity.ty < cut + gap));
  for (const entity of compact.entities) entity.ty = move(entity.ty);
  compact.height -= gap;
  for (const port of [...compact.inputs, ...compact.outputs]) {
    if ((port.side === 'left' || port.side === 'right') && port.offsetTile !== undefined) port.offsetTile = move(port.offsetTile);
  }
  const ports = new Set([
    ...compact.ports,
    ...compact.composition.blocks.flatMap((block) => block.ports),
    ...compact.composition.beltFlows.flatMap((flow) => [flow.source, flow.target]),
    ...compact.composition.fluidGroups.flat()
  ]);
  for (const port of ports) port.ty = move(port.ty);
  for (const block of compact.composition.blocks) block.ty = move(block.ty);
  const poleId = stackedRowLibrary.prototypes.pole;
  const poles = compact.entities.filter((entity) => entity.prototypeId === poleId);
  compact.powerConnections = wirePoles(poles.map(({ tx, ty }) => ({ x: tx, y: ty })), catalog, poleId)
    .map(([a, b]): [number, number] => [poles[a]!.id, poles[b]!.id]);
  return {
    blueprint: compact,
    gap,
    strips: [{ copy: 0, top: 0, bottom: cut }, { copy: 1, top: cut, bottom: compact.height }]
  };
}

describe('proven seams, gaps without links and copy admission', () => {
  it('mandatory regression test: chemical over advanced-circuit has gap = 1, and the old geometry (gap = 0) merges crude oil without validator errors', () => {
    const chemical = unitById.get('chemical-pack-red-compact')!;
    const advanced = unitById.get('production-pack-red-compact--advanced-circuit')!;
    const built = buildPair([chemical, advanced], true);
    const strips = rowStripsOf(built.blueprint, built.groupOfBlock);
    const gap = strips[1]!.top - strips[0]!.bottom;
    expect(gap).toBe(1);
    const cleanReport = checkSeamStructure(built.blueprint, strips, catalog);
    expect(seamStructureClean(cleanReport)).toBe(true);
    expect(pipeline.run(built.blueprint, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);

    const seamLines = renderGridToAscii(built.blueprint, catalog).split('\n').slice(Math.max(0, strips[0]!.bottom - 4), strips[1]!.top + 4).join('\n');
    console.log(`chemical/advanced-circuit seam (gap=${gap}):\n${seamLines}`);

    const exported = exportable(built.blueprint, catalog);
    const decoded = codec.fromDto(codec.decode(codec.encode(exported, catalog)), catalog);
    expect(decoded.entities.length).toBe(exported.entities.length);

    const old = squeezeOutGap(built.blueprint, built.groupOfBlock);
    expect(pipeline.run(old.blueprint, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    const oldReport = checkSeamStructure(old.blueprint, old.strips, catalog);
    expect(oldReport.s2.some(({ kind }) => kind === 'fluid')).toBe(true);
  });

  it('all pairs within a belt tier (23×23 red + 14×14 yellow, packed and unpacked) have no functional links, pass the validator and have the expected beacons', () => {
    expect(independentUnits).toHaveLength(80);
    const provenUnitIds = new Set(provenSeams.map(({ upper }) => upper));
    const groups = [
      independentUnits.filter((unit) => unit.source.entry.beltTier === 'red' && provenUnitIds.has(unit.id)),
      independentUnits.filter((unit) => unit.source.entry.beltTier === 'yellow' && provenUnitIds.has(unit.id))
    ];
    const expectedBeaconsFor = (units: readonly WorkshopUnit[]) => {
      if (units.some((u) => u.nodes.some((n) => (n.beaconCount ?? 0) > 0))) return [1];
      return units.some((u) => u.nodes.some((n) => (catalog.getEntity(n.machineId).moduleSlots ?? 0) > 0)) ? [0] : [];
    };
    for (const group of groups) {
      for (const packed of [true, false]) {
        for (const a of group) {
          for (const b of group) {
            const built = buildPair([a, b], packed);
            const strips = rowStripsOf(built.blueprint, built.groupOfBlock);
            const report = checkSeamStructure(built.blueprint, strips, catalog);
            expect(seamStructureClean(report), `${packed ? 'P' : 'U'} ${a.id} / ${b.id}`).toBe(true);
            expect(pipeline.run(built.blueprint, catalog).filter(({ severity }) => severity === 'error'), `${packed ? 'P' : 'U'} ${a.id} / ${b.id}`).toEqual([]);
            expect(beaconCounts(built.blueprint), `${packed ? 'P' : 'U'} ${a.id} / ${b.id}`).toEqual(expectedBeaconsFor([a, b]));
          }
        }
      }
    }
  }, 60_000);

  it('the gap found only from the rows next to the seam equals the gap of whole copies and the one recorded in provenSeams', () => {
    // The seam between copies is between the bottom workshop of the upper copy and the top workshop of the lower one (a copy can be a whole factory).
    const measured = provenSeams.map(({ upper, lower, gap, packed }) => {
      const { composed, groupOfBlock } = buildPair([unitById.get(upper)!, unitById.get(lower)!], packed);
      const stacked = composed!.trunk.order.map((index) => composed!.instances[index]!);
      const groups = [0, 1].map((group) => stacked.filter(({ workshop, copy }) => groupOfBlock.get(`${workshop}#${copy}`) === group));
      const [top, bottom] = [groups[0]!.at(-1)!, groups[1]![0]!];
      expect(stacked.indexOf(bottom), upper).toBe(stacked.indexOf(top) + 1);
      expect(measureGap(top, bottom, catalog), upper).toBe(gap);
      expect(probeGap(top, bottom, catalog), upper).toBe(gap);
      return { id: upper, tier: top.problem.beltTier, first: bottom, last: top };
    });
    // Different workshops one above another: the same belt tier, in any order.
    const gaps = new Set<number>();
    for (const a of measured) {
      for (const b of measured) {
        if (a === b || a.tier !== b.tier) continue;
        const gap = probeGap(a.last, b.first, catalog);
        expect(measureGap(a.last, b.first, catalog), `${a.id} / ${b.id}`).toBe(gap);
        gaps.add(gap);
      }
    }
    expect(gaps.size).toBeGreaterThan(1);
  }, 60_000);

  it('all triples within a belt tier (16×16×16 base red + edge triples of heavy workshops; for yellow likewise: 9×9×9 + edge ones) have no functional links and have the expected beacons', () => {
    const provenUnitIds = new Set(provenSeams.map(({ upper }) => upper));
    const tiers = (['red', 'yellow'] as const).map((tier) => independentUnits.filter((unit) => unit.source.entry.beltTier === tier && provenUnitIds.has(unit.id)));
    expect(tiers.map((group) => group.filter((unit) => unit.entities < 600).length)[1]).toBe(10);
    const expectedBeaconsFor = (units: readonly WorkshopUnit[]) => {
      if (units.some((u) => u.nodes.some((n) => (n.beaconCount ?? 0) > 0))) return [1];
      return units.some((u) => u.nodes.some((n) => (catalog.getEntity(n.machineId).moduleSlots ?? 0) > 0)) ? [0] : [];
    };
    const checkTriple = (triple: readonly [WorkshopUnit, WorkshopUnit, WorkshopUnit]) => {
      const built = buildPair(triple, true);
      const strips = rowStripsOf(built.blueprint, built.groupOfBlock);
      const report = checkSeamStructure(built.blueprint, strips, catalog);
      const key = triple.map(({ id }) => id).join(' / ');
      expect(seamStructureClean(report), key).toBe(true);
      expect(beaconCounts(built.blueprint), key).toEqual(expectedBeaconsFor(triple));
    };
    for (const proven of tiers) {
      const light = proven.filter((unit) => unit.entities < 600);
      for (const a of light) for (const b of light) for (const c of light) checkTriple([a, b, c]);
      for (const heavy of proven.filter((unit) => unit.entities >= 600)) {
        checkTriple([heavy, heavy, heavy]);
        for (const unit of proven) {
          for (const triple of [
            [heavy, unit, heavy],
            [unit, heavy, unit],
            [heavy, heavy, unit],
            [unit, heavy, heavy]
          ] as const) checkTriple(triple);
        }
      }
    }
  }, 180_000);

  it('300 out of 300 random mixes of 2, 3 and 4 products compose cleanly and pass S-static and the validator', async () => {
    let seed = 20261216;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const products = independentUnits.filter((unit) => unit.source.entry.beltTier === 'red').map((unit) => unit.product);
    for (const size of [2, 3, 4]) {
      for (let i = 0; i < 100; i++) {
        const pool = [...products];
        const targets = Array.from({ length: size }, () => {
          const itemId = pool.splice(Math.floor(rnd() * pool.length), 1)[0]!;
          const matching = independentUnits.filter((u) => u.source.entry.beltTier === 'red' && u.product === itemId);
          const minEntities = Math.min(...matching.map((u) => u.entities));
          const maxRate = Math.max(...matching.map((u) => u.rate));
          const ratePerSecond = maxRate < 0.5
            ? Number((0.025 + rnd() * 0.25).toFixed(3))
            : minEntities > 1500
              ? Number((0.25 + rnd() * 1.75).toFixed(2))
              : Number((0.25 * 32 ** rnd()).toFixed(2));
          return { itemId, ratePerSecond };
        });
        const intent: ProductionIntent = { layoutMode: 'compact-factory', targets, options: { ...OPTION_SETS.red } };
        const graph = await solver.solve(intent, catalog);
        const choices = planWorkshops(intent, graph, allUnits, catalog);
        const units = choices.flatMap(({ unit, count }) => Array<WorkshopUnit>(count).fill(unit));
        const levels = choices.flatMap(({ load, count }) => Array<number>(count).fill(load));
        const built = assembleWorkshops(units, intent, catalog, stackedRowLibrary.prototypes, true);
        expect(built.composed?.limiters.missed ?? 0).toBe(0);
        const blueprint = relabel(built.blueprint, built.composed ? (id) => levels[built.groupOfBlock.get(id)!]! : levels[0]!);
        const strips = rowStripsOf(blueprint, built.groupOfBlock);
        const report = checkSeamStructure(blueprint, strips, catalog);
        expect(seamStructureClean(report), `size=${size} #${i}`).toBe(true);
        expect(pipeline.run(blueprint, catalog).filter(({ severity }) => severity === 'error'), `size=${size} #${i}`).toEqual([]);
        expect(beaconCounts(blueprint), `size=${size} #${i}`).toEqual([1]);
      }
    }
  }, 180_000);

  it('the engine checkSeamStructure/copyShapeHashes matches the records, provenSeams matches proven-seams.json and V2 of P1-c, and the splitter predicate is exact', async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const predictions = JSON.parse(readFileSync(path.join(root, 'tools/row-composer/sets/p1c-predictions.json'), 'utf8')) as P1cPredictions;
    const provenSpec = JSON.parse(readFileSync(path.join(root, 'tools/row-composer/sets/proven-seams.json'), 'utf8')) as P3SeamsFile;
    const v2Units = new Set(predictions.runs.filter((run) => run.group === 'V2').map((run) => run.copies[0]!.unit));
    const expectedUnits = [...new Set([...v2Units, 'iron15-red-compact', 'iron15-yellow-compact', 'logistic-pack-red-compact',
      'automation-1.32-red-compact', 'ec4.3-red-compact', 'iron3.29-red-compact', 'logistic-1.06-red-compact', 'military-1.09-red-compact', 'steel0.75-red-compact',
      'ac0.5-yellow-compact', 'ec2.5-yellow-compact', 'plastic6-yellow-compact',
      'lds-red-compact', 'rocket-fuel-red-compact', 'utility-pack-red-compact',
      'research1-red-compact', 'rocket-part0.1-red-compact',
      'production-1.01-red-compact', 'pu2.06-red-compact-d1',
      'automation-pack-yellow-compact', 'logistic-pack-yellow-compact', 'chemical0.5-yellow-compact', 'lds0.5-yellow-compact', 'rocket-fuel0.5-yellow-compact',
      'ec3-yellow-compact', 'ec3.75-yellow-compact', 'military-pack-yellow-compact', 'production0.25-yellow-compact', 'pu0.25-yellow-compact'])].sort();
    expect(provenSeams.map(({ upper }) => upper)).toEqual(expectedUnits);
    expect(provenSeams.map(({ upper }) => upper)).toEqual(provenSpec.seams.map(({ upper }) => upper).sort());
    for (const unit of independentUnits) {
      const built = buildPair([unit], false);
      const strips = rowStripsOf(built.blueprint, built.groupOfBlock);
      const [engineShape] = await copyShapeHashes(built.blueprint, strips, catalog);
      const gateShape = copyShape(built.blueprint, { copy: 0, top: strips[0]!.top, bottom: strips[0]!.bottom }, catalog);
      expect(engineShape!.sha).toBe(gateShape.sha);
      const seam = provenSeams.find((entry) => entry.upper === unit.id && entry.lower === unit.id);
      const spec = provenSpec.seams.find((entry) => entry.upper === unit.id);
      if (seam || spec) {
        expect(seam, unit.id).toBeDefined();
        expect(spec, unit.id).toBeDefined();
        expect(seam!.upperSha).toBe(gateShape.sha);
        expect(seam!.lowerSha).toBe(gateShape.sha);
        expect(spec!.upperSha).toBe(gateShape.sha);
      } else {
        expect(
          unit.id.startsWith('utility-pack-red-compact--')
            || unit.id.startsWith('research1-red-compact--')
            || unit.id.startsWith('rocket-part0.1-red-compact--')
            // The separate workshops of capacity nominals are the same as in the stacks at 1 and 2/s and were not proven separately.
            || unit.id.startsWith('production-1.01-red-compact--')
            || unit.id.startsWith('pu2.06-red-compact-d1--')
            || /^(military-pack|pu0\.25|logistic-pack|chemical0\.5|production0\.25|lds0\.5)-yellow-compact--/.test(unit.id),
          unit.id
        ).toBe(true);
      }
    }
    const splittersByCapability = catalog.listEntities!().filter((p) => p.beltCapacity !== undefined && p.maxUndergroundDistance === undefined && p.category !== 'belt').map((p) => p.id).sort();
    const splittersByCategory = catalog.listEntities!().filter((p) => p.category === 'splitter').map((p) => p.id).sort();
    expect(splittersByCapability).toEqual(splittersByCategory);
  });

  it('seam admission: opens new homogeneous stacks, respects the excluded 0.75025 and new mixes, and accepts the reverse order of mix targets', async () => {
    const misses: string[] = [];
    const engine = new EngineOrchestrator({
      layoutStrategies: [createRowFactoryStrategy({ library: stackedRowLibrary, onMiss: (reason) => misses.push(reason) })],
      layoutStrategiesExclusive: true
    });
    const baseOptions = standCase('x-pu4-red').request.intent.options;
    const run = (targets: Array<{ itemId: string; ratePerSecond: number }>) =>
      engine.run({ layoutMode: 'compact-factory', targets, options: baseOptions }, catalog);

    for (const [itemId, ratePerSecond, expectedCopies] of [
      // automation, military and EC: fewer copies of capacity workshops (1.32 and 1.09/s) and of the small EC (4.3/s).
      ['automation-science-pack', 8.5, 7],
      ['iron-plate', 30, 2],
      ['logistic-science-pack', 8.5, 9],
      ['military-science-pack', 8.5, 8],
      ['chemical-science-pack', 8.5, 9],
      ['production-science-pack', 8.5, 9],
      ['processing-unit', 10.5, 6],
      ['steel-plate', 10, 4],
      ['electronic-circuit', 25, 6],
      ['advanced-circuit', 10, 5]
    ] as const) {
      const first = await run([{ itemId, ratePerSecond }]);
      const second = await run([{ itemId, ratePerSecond }]);
      expect(first.artifact.blueprintString, `${itemId}@${ratePerSecond}`).toBe(second.artifact.blueprintString);
      const spatial = first.artifact.blocks[0]!.spatial;
      expect(spatial.outputs.filter((port) => port.itemId === itemId)).toHaveLength(expectedCopies);
      expect(spatial.outputs.reduce((sum, port) => sum + port.ratePerSec, 0)).toBeCloseTo(ratePerSecond, 6);
      expect(pipeline.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    }

    // Yellow iron 30/s (site-iron30-default) is admitted without beacons by a proven seam.
    const yellowOptions = {
      gameVersion: 'vanilla-2.0' as const,
      beltTier: 'yellow' as const,
      preferredMachines: ['assembling-machine-2', 'steel-furnace'] as const,
      outputMode: 'blueprint-book' as const,
      optimizationProfile: 'compact' as const,
      modulePreset: 'none' as const
    };
    const y1 = await engine.run({ layoutMode: 'compact-factory', targets: [{ itemId: 'iron-plate', ratePerSecond: 30 }], options: { ...yellowOptions, preferredMachines: [...yellowOptions.preferredMachines] } }, catalog);
    const y2 = await engine.run({ layoutMode: 'compact-factory', targets: [{ itemId: 'iron-plate', ratePerSecond: 30 }], options: { ...yellowOptions, preferredMachines: [...yellowOptions.preferredMachines] } }, catalog);
    expect(y1.artifact.blueprintString).toBe(y2.artifact.blueprintString);
    const ySpatial = y1.artifact.blocks[0]!.spatial;
    expect([ySpatial.width, ySpatial.height]).toEqual([24, 26]);
    expect(ySpatial.outputs.filter((port) => port.itemId === 'iron-plate')).toHaveLength(2);
    expect(pipeline.run(ySpatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);

    // Yellow EC 15/s, plastic 30/s and AC 2/s are admitted by proven seams and are smaller in area than the base.
    for (const [itemId, ratePerSecond, expectedCopies, expectedW, expectedH] of [
      ['electronic-circuit', 15, 4, 32, 56],
      ['plastic-bar', 30, 5, 25, 104],
      ['advanced-circuit', 2, 4, 16, 132]
    ] as const) {
      const p8a = await engine.run({ layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }], options: { ...OPTION_SETS.yellow } }, catalog);
      const p8b = await engine.run({ layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }], options: { ...OPTION_SETS.yellow } }, catalog);
      expect(p8a.artifact.blueprintString, itemId).toBe(p8b.artifact.blueprintString);
      const sp = p8a.artifact.blocks[0]!.spatial;
      expect([sp.width, sp.height], itemId).toEqual([expectedW, expectedH]);
      expect(sp.outputs.filter((port) => port.itemId === itemId)).toHaveLength(expectedCopies);
      expect(sp.outputs.reduce((sum, port) => sum + port.ratePerSec, 0)).toBeCloseTo(ratePerSecond, 6);
      expect(pipeline.run(sp, catalog).filter(({ severity }) => severity === 'error'), itemId).toEqual([]);
    }

    // Yellow workshops open stacks only where the seam is proven (production on 20-min settle segments).
    const yellow = (itemId: string, ratePerSecond: number) =>
      engine.run({ layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }], options: { ...OPTION_SETS.yellow } }, catalog);
    for (const [itemId, ratePerSecond, expectedCopies] of [
      ['automation-science-pack', 2, 2], ['logistic-science-pack', 2, 2], ['chemical-science-pack', 1, 2],
      ['low-density-structure', 1, 2], ['rocket-fuel', 1, 2], ['production-science-pack', 0.2, 1], ['production-science-pack', 0.5, 2], ['production-science-pack', 1, 4], ['processing-unit', 0.5, 2], ['military-science-pack', 2, 2]
    ] as const) {
      const sp = (await yellow(itemId, ratePerSecond)).artifact.blocks[0]!.spatial;
      expect(sp.outputs.filter((port) => port.itemId === itemId), itemId).toHaveLength(expectedCopies);
      expect(sp.outputs.reduce((sum, port) => sum + port.ratePerSec, 0), itemId).toBeCloseTo(ratePerSecond, 6);
      expect(pipeline.run(sp, catalog).filter(({ severity }) => severity === 'error'), itemId).toEqual([]);
    }
    // ec3 and ec3.75 with chains where they are smaller than ec2.5; at 2.5 and 10/s ec2.5 stays, at 15/s ec3.75 ×4.
    for (const [ratePerSecond, expectedCopies, size] of [[2.5, 1, [21, 15]], [3, 1, [27, 15]], [6, 2, [27, 30]], [7.83, 3, [27, 45]], [9, 3, [27, 45]], [10, 4, [21, 60]],
      [3.17, 1, [32, 14]], [7.5, 2, [32, 28]], [11, 3, [32, 42]], [15, 4, [32, 56]]] as const) {
      const sp = (await yellow('electronic-circuit', ratePerSecond)).artifact.blocks[0]!.spatial;
      expect([sp.width, sp.height], `${ratePerSecond}`).toEqual(size);
      expect(sp.outputs.filter((port) => port.itemId === 'electronic-circuit'), `${ratePerSecond}`).toHaveLength(expectedCopies);
      expect(sp.outputs.reduce((sum, port) => sum + port.ratePerSec, 0), `${ratePerSecond}`).toBeCloseTo(ratePerSecond, 6);
      expect(pipeline.run(sp, catalog).filter(({ severity }) => severity === 'error'), `${ratePerSecond}`).toEqual([]);
    }
    // The production seam is proven from 0.502 but recorded from 0.7734: below that (up to 0.58/s for three copies) the current composer has fewer entities in places.
    const production = unitById.get('production0.25-yellow-compact')!;
    expect([0.77, 0.774, 1].map((level) => seamsForAdmission([production, production], [level, level])?.length)).toEqual([undefined, 1, 1]);
    for (const [itemId, ratePerSecond] of [['production-science-pack', 0.3], ['production-science-pack', 0.55], ['utility-science-pack', 0.25]] as const) {
      await expect(yellow(itemId, ratePerSecond), itemId).rejects.toBeInstanceOf(BlueprintValidationError);
    }

    // chemical at 0.75025 is removed from admission (seamsForAdmission rejects it, there are no exact x2/x4 records anymore).
    const chemical = unitById.get('chemical-pack-red-compact')!;
    expect(seamsForAdmission([chemical, chemical], [0.75025, 0.75025])).toBeUndefined();
    expect(seamsForAdmission([chemical, chemical], [0.85, 0.85])).toHaveLength(1);
    misses.length = 0;
    await expect(run([{ itemId: 'chemical-science-pack', ratePerSecond: 1.5005 }])).rejects.toBeInstanceOf(BlueprintValidationError);
    expect(misses).toEqual(['NO_STAND']);

    // Mixes outside an exact SHA stay closed.
    misses.length = 0;
    await expect(run([{ itemId: 'chemical-science-pack', ratePerSecond: 1 }, { itemId: 'advanced-circuit', ratePerSecond: 2 }])).rejects.toBeInstanceOf(BlueprintValidationError);
    expect(misses).toEqual(['NO_STAND']);

    // Target order for all proven mix runs: the reverse order gives exactly the same SHA-256.
    const provenMixRuns = verifiedRows
      .filter((shape) => shape.items.length > 1)
      .flatMap((shape) => shape.runs.map(([, ...rates]) => ({ shape, rates })));
    expect(provenMixRuns).toHaveLength(17);
    // The same targets (automation 1 + EC 5) are given by a smaller proven mix with two small EC workshops (768 tiles).
    const replaced = new Map([['rows automation-pack-red-compact x1 + pu2-red-compact-d1--electronic-circuit x1', 'rows automation-pack-red-compact x1 + ec4.3-red-compact x2']]);
    for (const { shape, rates } of provenMixRuns) {
      const reversedTargets = shape.items.map((itemId, index) => ({ itemId, ratePerSecond: rates[index]! })).reverse();
      const res = await run(reversedTargets);
      const served = verifiedRows.find(({ label }) => label === (replaced.get(shape.label) ?? shape.label))!;
      expect(digest(engineString(res.artifact.blocks[0]!)), `${shape.label} ${rates.join(',')}`).toBe(served.sha256);
    }

    // Negative geometry check: changing an entity breaks the match with provenSeams.
    const auto = unitById.get('automation-pack-red-compact')!;
    const mutated = structuredClone(buildPair([auto, auto], true).blueprint);
    const seam = provenSeams.find((entry) => entry.upper === auto.id)!;
    const targetPole = mutated.entities.find((entity) => catalog.getEntity(entity.prototypeId).category !== 'power-pole')!;
    targetPole.dir = targetPole.dir === 'N' ? 'S' : 'N';
    const [tamperedShape] = await copyShapeHashes(mutated, [{ copy: 0, top: 0, bottom: 19 }], catalog);
    expect(tamperedShape!.sha).not.toBe(seam.upperSha);
  }, 60_000);
});
