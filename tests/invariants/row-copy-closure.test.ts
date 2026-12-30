import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintValidationError, EngineOrchestrator, LinearProductionSolver,
  createRowFactoryStrategy, createStampValidation, rowLibrary, spatialMachineEffects
} from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { wirePoles } from '../../packages/engine/src/rows/emit';
import { relabel } from '../../packages/engine/src/rows/relabel';
import { checkSeamStructure, rowStripsOf, seamStructureClean } from '../../packages/engine/src/rows/seam';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { planWorkshops, workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import type { WorkshopUnit } from '../../packages/engine/src/rows/workshopPlan';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';
import { GATE_REQUESTS } from '../../tools/row-composer/src/gate/requests';

const catalog = new VanillaCatalog();
const solver = new LinearProductionSolver();
const pipeline = createStampValidation();
const allUnits = workshopUnits(rowLibrary);
const independentUnits = allUnits.filter((unit) => !unit.linkInputs.length);

function outwardBeltEnds(blueprint: WiredBlueprint, gameCatalog: IGameDataCatalog): string[] {
  const ports = new Set((blueprint.ports ?? []).map((port) => `${port.tx},${port.ty}`));
  const hits: string[] = [];
  for (const entity of blueprint.entities) {
    if (ports.has(`${entity.tx},${entity.ty}`)) continue;
    const proto = gameCatalog.getEntity(entity.prototypeId);
    const isBeltLike = proto.category === 'belt' || entity.undergroundType === 'output';
    if (!isBeltLike) continue;
    const leaves = (entity.dir === 'W' && entity.tx === 0)
      || (entity.dir === 'E' && entity.tx === blueprint.width - 1)
      || (entity.dir === 'N' && entity.ty === 0)
      || (entity.dir === 'S' && entity.ty === blueprint.height - 1);
    if (leaves) hits.push(`${entity.prototypeId}@(${entity.tx},${entity.ty})${entity.dir}`);
  }
  return hits;
}

function wireComponentCount(blueprint: WiredBlueprint): number {
  const poleId = rowLibrary.prototypes.pole;
  const poles = blueprint.entities.filter((entity) => entity.prototypeId === poleId).map(({ tx, ty }) => ({ x: tx, y: ty }));
  if (!poles.length) return 0;
  const edges = wirePoles(poles, catalog, poleId);
  const adj = poles.map(() => [] as number[]);
  for (const [a, b] of edges) {
    adj[a]!.push(b);
    adj[b]!.push(a);
  }
  const seen = new Set([0]);
  for (const curr of seen) for (const next of adj[curr]!) seen.add(next);
  return seen.size === poles.length ? 1 : 2;
}

function beaconCounts(blueprint: WiredBlueprint): number[] {
  const effects = spatialMachineEffects(blueprint, catalog);
  const counts = new Set<number>();
  for (const entity of blueprint.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    if (prototype.moduleSlots && prototype.craftingSpeed) counts.add(effects(entity).beaconCount);
  }
  return [...counts];
}

async function verifyRandomMix(intent: ProductionIntent, label: string, expectedBeaconCount: 0 | 1): Promise<void> {
  const graph = await solver.solve(intent, catalog);
  const choices = planWorkshops(intent, graph, allUnits, catalog);
  const units = choices.flatMap(({ unit, count }) => Array<WorkshopUnit>(count).fill(unit));
  const levels = choices.flatMap(({ load, count }) => Array<number>(count).fill(load));
  const built = assembleWorkshops(units, intent, catalog, rowLibrary.prototypes, true);
  expect(built.composed?.limiters.missed ?? 0, `${label} limiters`).toBe(0);
  const blueprint = relabel(built.blueprint, built.composed ? (id) => levels[built.groupOfBlock.get(id)!]! : levels[0]!);
  const strips = rowStripsOf(blueprint, built.groupOfBlock);
  const report = checkSeamStructure(blueprint, strips, catalog);
  expect(seamStructureClean(report), `${label} seam`).toBe(true);
  expect(pipeline.run(blueprint, catalog).filter(({ severity }) => severity === 'error'), `${label} validator`).toEqual([]);
  expect(outwardBeltEnds(blueprint, catalog), `${label} outward belts`).toEqual([]);
  expect(wireComponentCount(blueprint), `${label} power network`).toBe(1);
  if (expectedBeaconCount === 1) {
    expect(beaconCounts(blueprint), `${label} beacons`).toEqual([1]);
  } else {
    expect(beaconCounts(blueprint).every((count) => count === 0), `${label} beacons`).toBe(true);
  }
}

describe('Final closure — new mixes and real coverage of 203 requests', () => {
  it('300 new random red mixes (seed 20261217, 100 each of 2/3/4 products) pass all checks', async () => {
    let seed = 20261217;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const redProducts = [...new Set(independentUnits.filter((u) => u.source.entry.beltTier === 'red').map((u) => u.product))].sort();
    expect(redProducts).toHaveLength(18);
    for (const size of [2, 3, 4] as const) {
      for (let i = 0; i < 100; i++) {
        const pool = [...redProducts];
        const targets = Array.from({ length: size }, () => {
          const itemId = pool.splice(Math.floor(rnd() * pool.length), 1)[0]!;
          const matching = independentUnits.filter((u) => u.source.entry.beltTier === 'red' && u.product === itemId);
          const minEntities = Math.min(...matching.map((u) => u.entities));
          const maxRate = Math.max(...matching.map((u) => u.rate));
          const ratePerSecond = maxRate < 0.5
            ? Number((0.025 + rnd() * 0.25).toFixed(3))
            : minEntities > 1500
              ? Number((0.25 + rnd() * 1.75).toFixed(2))
              : Number((0.25 + rnd() * 7.75).toFixed(2));
          return { itemId, ratePerSecond };
        });
        await verifyRandomMix(
          { layoutMode: 'compact-factory', targets, options: { ...OPTION_SETS.red } },
          `red size=${size} #${i}`,
          1
        );
      }
    }
  }, 180_000);

  it('100 new random yellow mixes (seed 20261218: 40×2, 40×3, 20×4 products) pass all checks', async () => {
    let seed = 20261218;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const yellowBounds: ReadonlyArray<[string, number]> = [
      ['iron-plate', 30],
      ['electronic-circuit', 15],
      ['plastic-bar', 30],
      ['advanced-circuit', 2]
    ];
    for (const [size, count] of [[2, 40], [3, 40], [4, 20]] as const) {
      for (let i = 0; i < count; i++) {
        const pool = [...yellowBounds];
        const targets = Array.from({ length: size }, () => {
          const [itemId, maxRate] = pool.splice(Math.floor(rnd() * pool.length), 1)[0]!;
          return { itemId, ratePerSecond: Number((0.25 + rnd() * (maxRate - 0.25)).toFixed(2)) };
        });
        await verifyRandomMix(
          { layoutMode: 'compact-factory', targets, options: { ...OPTION_SETS.yellow } },
          `yellow size=${size} #${i}`,
          0
        );
      }
    }
  }, 120_000);

  it('real generator coverage (createRowFactoryStrategy without forced experiments) over all 203 requests is exactly 197/203', async () => {
    expect(GATE_REQUESTS).toHaveLength(203);
    const servedIds: string[] = [];
    const missCounts: Record<string, number> = {};
    const shas = new Map<string, string>();
    for (const request of GATE_REQUESTS) {
      let reason: string | undefined;
      const engine = new EngineOrchestrator({
        layoutStrategies: [createRowFactoryStrategy({ onMiss: (code) => { reason = code; } })],
        layoutStrategiesExclusive: true
      });
      try {
        const { artifact } = await engine.run(request.intent, catalog);
        const spatial = artifact.blocks[0]!.spatial;
        expect(pipeline.run(spatial, catalog).filter(({ severity }) => severity === 'error'), request.id).toEqual([]);
        servedIds.push(request.id);
        shas.set(request.id, artifact.blueprintString);
      } catch (error) {
        expect(error, request.id).toBeInstanceOf(BlueprintValidationError);
        const code = reason ?? 'UNCODED';
        missCounts[code] = (missCounts[code] ?? 0) + 1;
      }
    }
    expect(servedIds).toHaveLength(197);
    expect(missCounts).toEqual({ CONFIG: 6 });

    for (const id of ['nc-b1-ec-20', 'nc-b2-pu-3', 'nc-b4-ac2-ec', 'ec15-yellow-compact', 'plastic30-yellow-compact', 'ac2-yellow-compact']) {
      const request = GATE_REQUESTS.find((item) => item.id === id)!;
      const engine = new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy()], layoutStrategiesExclusive: true });
      const repeat = await engine.run(request.intent, catalog);
      expect(repeat.artifact.blueprintString, id).toBe(shas.get(id));
    }
  }, 180_000);
});
