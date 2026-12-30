import { beforeAll, describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import {
  BlueprintCodec,
  EngineOrchestrator,
  createStampValidation,
  renderGridToAscii
} from '@fbs/engine';
import { computeBeltStackFactors } from '../../packages/engine/src/grid/beltStacks.js';
import { inserterEndpoints, tileKey } from '../../packages/engine/src/grid/beltNetwork.js';
import { encodeValidatorInput } from '../../packages/engine/src/validators/validatorKernelInput.js';
import {
  effectiveBeltTransferRate,
  effectiveDirectTransferRate,
  laneOutputInserters,
  shortInserters
} from '../../packages/engine/src/grid/inserterGeometry.js';
import type { IGameDataCatalog, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { findForbiddenEntities } from '../../tools/ingame-verify/src/platformStand.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

let catalog: IGameDataCatalog;
const wasm = loadValidatorsModule();
const codec = new BlueprintCodec();

const promethiumSupplied = [{ itemId: 'biter-egg' }, { itemId: 'quantum-processor' }];

function makeOrchestrator(useWasm = false) {
  return new EngineOrchestrator({
    solver: new HighsProductionSolver({ selectLoadouts: true }),
    compact: { fastFirst: true },
    ...(useWasm && wasm ? { validatorKernel: createWasmValidatorKernel(wasm) } : {})
  });
}

function platformIntent(
  itemId: string,
  ratePerSecond: number,
  layoutMode?: 'compact-factory' | 'main-bus',
  extra: Partial<ProductionIntent['options']> = {}
): ProductionIntent {
  return {
    ...(layoutMode && { layoutMode }),
    targets: [{ itemId, ratePerSecond }],
    options: {
      gameVersion: 'space-age',
      surfaceId: 'space-platform',
      beltTier: 'red',
      outputMode: 'blueprint-book',
      preferredMachines: [...spaceAgePreferredMachines['space-platform']],
      ...extra
    }
  };
}

function assertRoundTrip(bp: SpatialBlueprintIR, label: string) {
  const encoded = codec.encode(bp, catalog);
  const decoded = codec.decode(encoded);
  const back = codec.fromDto(decoded, catalog, bp.id);
  expect(back.entities.length, `${label} entity count round-trip`).toBe(bp.entities.length);
  const sig = (s: { entities: readonly { prototypeId: string; tx: number; ty: number; dir: string }[] }) =>
    s.entities.map((e) => `${e.prototypeId}@${e.tx},${e.ty}:${e.dir}`).sort();
  expect(sig(back), `${label} entity signature round-trip`).toEqual(sig(bp));
}

function checkNoStackedUnitItems(bp: SpatialBlueprintIR, label: string) {
  const baseRed = catalog.getBeltThroughput('red');
  const stackFactors = computeBeltStackFactors(bp, catalog);
  for (const port of [...bp.inputs, ...bp.outputs]) {
    if (port.isFluid) continue;
    const stackSize = catalog.getStackSize?.(port.itemId);
    if (stackSize === 1) {
      expect(port.beltStackSize ?? 1, `${label}: ${port.id} must not stack`).toBe(1);
      expect(port.ratePerSec, `${label}: ${port.id} must fit base red belt`).toBeLessThanOrEqual(baseRed + 1e-6);
    }
  }
  // Check belt tiles reachable directly from stackSize=1 input ports.
  const byTile = new Map<string, typeof bp.entities[number]>();
  for (const e of bp.entities) byTile.set(tileKey(e.tx, e.ty), e);
  for (const port of bp.inputs) {
    if (port.isFluid || port.offsetTile === undefined || catalog.getStackSize?.(port.itemId) !== 1) continue;
    const [tx, ty] = port.side === 'left' ? [0, port.offsetTile]
      : port.side === 'right' ? [bp.width - 1, port.offsetTile]
        : port.side === 'top' ? [port.offsetTile, 0]
          : [port.offsetTile, bp.height - 1];
    const belt = byTile.get(tileKey(tx, ty));
    if (belt) expect(stackFactors.get(belt.id) ?? 1, `${label}: entry belt for ${port.itemId}`).toBe(1);
  }
}

beforeAll(async () => {
  catalog = await loadSpaceAgeCatalog();
});

describe('stackSize-aware inserter & belt-stack physics', () => {
  it('caps bulk and stack inserters by item stack size relative to fast inserter without bogus upgrades', () => {
    const fast = catalog.getEntity('fast-inserter');
    const bulk = catalog.getEntity('bulk-inserter');
    const stack = catalog.getEntity('stack-inserter');
    const inserter = catalog.getEntity('inserter');
    const long = catalog.getEntity('long-handed-inserter');

    expect(effectiveBeltTransferRate(inserter, catalog, 1)).toBeCloseTo(0.83, 6);
    expect(effectiveBeltTransferRate(long, catalog, 1)).toBeCloseTo(1.18, 6);
    expect(effectiveBeltTransferRate(fast, catalog, 1)).toBeCloseTo(2.3, 6);
    expect(effectiveBeltTransferRate(bulk, catalog, 1)).toBeCloseTo(2.3, 6);
    expect(effectiveDirectTransferRate(bulk, catalog, 1)).toBeCloseTo(2.5, 6);
    expect(effectiveBeltTransferRate(bulk, catalog, 2)).toBeCloseTo(4.6, 6);
    expect(effectiveDirectTransferRate(bulk, catalog, 2)).toBeCloseTo(5.0, 6);
    expect(effectiveBeltTransferRate(bulk, catalog, 3)).toBeCloseTo(5.3, 6);
    expect(effectiveBeltTransferRate(stack, catalog, 1)).toBeCloseTo(2.3, 6);
    expect(effectiveDirectTransferRate(stack, catalog, 1)).toBeCloseTo(2.5, 6);
    expect(effectiveBeltTransferRate(stack, catalog, 14)).toBeCloseTo(30, 6);

    const arms1 = shortInserters(catalog, 10, 5, true, true, 1);
    expect(arms1.prototype.id).toBe('fast-inserter');
    expect(arms1.count).toBe(5);

    // laneLoad=12, laneRate=15: 12 - 2 = 10 > 0.63 * 15 = 9.45 (busy lane).
    // At itemStackSize=1, bulk/stack offer no busy-rate gain over fast (1.1/s), so keep 2 fast inserters.
    const outArms1 = laneOutputInserters(catalog, 2.0, 5, 12, 15, true, true, false, 1);
    expect(outArms1.prototype.id).toBe('fast-inserter');
    expect(outArms1.count).toBe(2);
  });
});

describe('promethium-science-pack on space-platform', () => {
  const rates = [0.1, 1.01, 3.17, 4.0, 15.0] as const;

  it.each(rates)('builds valid, deterministic, round-trip book block at %s/s', { timeout: 60_000 }, async (rate) => {
    const intent = platformIntent('promethium-science-pack', rate, undefined, { suppliedItems: promethiumSupplied });
    const engine = makeOrchestrator(false);
    const runA = await engine.run(intent, catalog);
    const runB = await engine.run(intent, catalog);
    expect(runA.artifact.exportString).toBe(runB.artifact.exportString);

    const block = runA.artifact.blocks[0]!.spatial;
    expect(findForbiddenEntities(block, catalog)).toEqual([]);
    checkNoStackedUnitItems(block, `promethium-${rate}`);
    assertRoundTrip(block, `promethium-${rate}`);

    const tsIssues = createStampValidation().run(block, catalog);
    expect(tsIssues.filter((i) => i.severity === 'error'), `TS errors at ${rate}/s`).toEqual([]);

    // No bulk-inserter should be placed on promethium-asteroid-chunk (stackSize=1) feeds.
    const tiles = new Map<string, typeof block.entities[number]>();
    for (const e of block.entities) tiles.set(tileKey(e.tx, e.ty), e);
    if (rate === 0.1 || rate === 1.01 || rate === 3.17 || rate === 4.0) {
      const plants = block.entities.filter((e) => e.recipeId === 'promethium-science-pack');
      expect(plants.length).toBe(1);
      const plant = plants[0]!;
      const southFast = block.entities.filter((e) =>
        e.prototypeId === 'fast-inserter' && e.ty === plant.ty + 5
      );
      expect(southFast.length, `biter-egg inserter count at ${rate}/s`).toBe(rate <= 2.3 ? 1 : 2);
    }
    if (rate === 4.0) {
      const plants = block.entities.filter((e) => e.recipeId === 'promethium-science-pack');
      expect(plants.length).toBe(1);
      const plant = plants[0]!;
      const northArms = block.entities.filter((e) =>
        catalog.getEntity(e.prototypeId).category === 'inserter' && e.ty === plant.ty - 1
      );
      expect(northArms.length).toBe(5);
      expect(northArms.every((a) => a.prototypeId === 'fast-inserter')).toBe(true);
      const southLong = block.entities.filter((e) =>
        e.prototypeId === 'long-handed-inserter' && e.ty === plant.ty + 5
      );
      expect(southLong.length).toBe(1);
      // Verify the ASCII layout is clean and compact.
      expect(renderGridToAscii(block, catalog).split('\n').length).toBe(block.height);
    }
    for (const arm of block.entities) {
      if (arm.prototypeId !== 'bulk-inserter' && arm.prototypeId !== 'stack-inserter') continue;
      const [pickup] = inserterEndpoints(arm, tiles);
      const chunkPort = block.inputs.find((p) => p.itemId === 'promethium-asteroid-chunk');
      if (pickup && chunkPort && pickup.ty === chunkPort.offsetTile) {
        throw new Error(`${arm.prototypeId} unexpectedly placed on promethium-asteroid-chunk belt at (${arm.tx},${arm.ty})`);
      }
    }

    if (wasm) {
      const wasmIssues = createStampValidation(createWasmValidatorKernel(wasm)).run(block, catalog);
      expect(wasmIssues, `TS vs WASM parity at ${rate}/s`).toEqual(tsIssues);
    }
  });

  it.each([0.1, 1.0, 4.0] as const)('never stacks stackSize=1 chunks when beltStackSize=4 is requested (%s/s)', { timeout: 60_000 }, async (rate) => {
    const intent = platformIntent('promethium-science-pack', rate, undefined, {
      suppliedItems: promethiumSupplied,
      beltStackSize: 4
    });
    const run = await makeOrchestrator(false).run(intent, catalog);
    const block = run.artifact.blocks[0]!.spatial;
    checkNoStackedUnitItems(block, `promethium-stack4-${rate}`);
    expect(findForbiddenEntities(block, catalog)).toEqual([]);
    assertRoundTrip(block, `promethium-stack4-${rate}`);

    const tsIssues = createStampValidation().run(block, catalog);
    expect(tsIssues.filter((i) => i.severity === 'error')).toEqual([]);
    if (wasm) {
      const wasmIssues = createStampValidation(createWasmValidatorKernel(wasm)).run(block, catalog);
      expect(wasmIssues, `TS vs WASM parity stack4 ${rate}/s`).toEqual(tsIssues);
    }
  });

  it.each([
    ['compact-factory', 0.1],
    ['compact-factory', 1],
    ['main-bus', 0.1],
    ['main-bus', 1]
  ] as const)('builds %s at %s/s with 0 errors, determinism, and WASM parity', { timeout: 60_000 }, async (mode, rate) => {
    const intent = platformIntent('promethium-science-pack', rate, mode, { suppliedItems: promethiumSupplied });
    const engine = makeOrchestrator(false);
    const runA = await engine.run(intent, catalog);
    const runB = await engine.run(intent, catalog);
    expect(runA.artifact.exportString).toBe(runB.artifact.exportString);

    const bp = runA.artifact.blocks[0]!.spatial;
    expect(findForbiddenEntities(bp, catalog)).toEqual([]);
    checkNoStackedUnitItems(bp, `promethium-${mode}-${rate}`);
    assertRoundTrip(bp, `promethium-${mode}-${rate}`);

    const tsIssues = createStampValidation().run(bp, catalog);
    expect(tsIssues.filter((i) => i.severity === 'error')).toEqual([]);
    if (wasm) {
      const wasmIssues = createStampValidation(createWasmValidatorKernel(wasm)).run(bp, catalog);
      expect(wasmIssues, `TS vs WASM parity promethium ${mode} ${rate}/s`).toEqual(tsIssues);
    }
  });
});

describe('space-science-pack composed factories on space-platform', () => {
  it.each([
    ['compact-factory', 0.1],
    ['compact-factory', 1],
    ['main-bus', 0.1],
    ['main-bus', 1]
  ] as const)('builds %s at %s/s with 0 errors, 0 warnings, determinism, and WASM parity', { timeout: 60_000 }, async (mode, rate) => {
    const intent = platformIntent('space-science-pack', rate, mode);
    const engine = makeOrchestrator(false);
    const runA = await engine.run(intent, catalog);
    const runB = await engine.run(intent, catalog);
    expect(runA.artifact.exportString).toBe(runB.artifact.exportString);

    const bp = runA.artifact.blocks[0]!.spatial;
    expect(findForbiddenEntities(bp, catalog)).toEqual([]);
    assertRoundTrip(bp, `space-${mode}-${rate}`);

    if (mode === 'compact-factory') {
      const oxidePorts = bp.inputs.filter((p) => p.itemId === 'oxide-asteroid-chunk');
      expect(oxidePorts.length, `space-${mode}-${rate}: oxide-asteroid-chunk must split across consumers`).toBeGreaterThanOrEqual(2);
      const flows = (bp as { composition?: { beltFlows?: Array<{ source: { id: string; resourceId: string }; target: { id: string } }> } }).composition?.beltFlows ?? [];
      const targetsBySource = new Map<string, Set<string>>();
      for (const f of flows) {
        if (f.source.resourceId !== 'oxide-asteroid-chunk') continue;
        const set = targetsBySource.get(f.source.id) ?? new Set<string>();
        set.add(f.target.id.split('/')[0]!);
        targetsBySource.set(f.source.id, set);
      }
      for (const [sourceId, consumers] of targetsBySource) {
        expect(consumers.size, `space-${mode}-${rate}: ${sourceId} must feed only one consumer block`).toBe(1);
      }
    }

    const tsIssues = createStampValidation().run(bp, catalog);
    expect(tsIssues, `TS issues space ${mode} ${rate}/s`).toEqual([]);
    if (wasm) {
      const wasmIssues = createStampValidation(createWasmValidatorKernel(wasm)).run(bp, catalog);
      expect(wasmIssues, `TS vs WASM parity space ${mode} ${rate}/s`).toEqual(tsIssues);
    }
  });
});

describe('catalyst return past splitter with stackSize=1 item (TS vs WASM parity)', () => {
  it('propagates stackSize=1 catalyst cap across a filter splitter for bulk-inserter pickup', () => {
    // Producer crusher (2x3) makes iron-ore (stack=50) + metallic-asteroid-chunk (stack=1 catalyst).
    // Output belt runs E straight into a filter splitter (priority left = metallic-asteroid-chunk).
    // The filtered branch feeds a bulk-inserter picking up into a second crusher (NOT directly fed by bp.inputs).
    const cleanBp: SpatialBlueprintIR = {
      id: 'catalyst-splitter-parity',
      label: 'catalyst-splitter-parity',
      width: 12,
      height: 10,
      entities: [
        { id: 1, prototypeId: 'crusher', tx: 0, ty: 2, dir: 'N', recipeId: 'metallic-asteroid-crushing' },
        { id: 2, prototypeId: 'bulk-inserter', tx: 2, ty: 3, dir: 'W' },
        { id: 3, prototypeId: 'fast-transport-belt', tx: 3, ty: 3, dir: 'E' },
        {
          id: 4, prototypeId: 'fast-splitter', tx: 4, ty: 3, dir: 'E',
          splitterOutputPriority: 'left', splitterFilterItemId: 'metallic-asteroid-chunk'
        },
        { id: 5, prototypeId: 'fast-transport-belt', tx: 5, ty: 3, dir: 'E' },
        { id: 6, prototypeId: 'fast-transport-belt', tx: 6, ty: 3, dir: 'E' },
        { id: 7, prototypeId: 'bulk-inserter', tx: 6, ty: 4, dir: 'N' },
        { id: 8, prototypeId: 'crusher', tx: 6, ty: 5, dir: 'N', recipeId: 'metallic-asteroid-crushing' },
        { id: 9, prototypeId: 'fast-transport-belt', tx: 5, ty: 4, dir: 'S' },
        { id: 10, prototypeId: 'fast-transport-belt', tx: 5, ty: 5, dir: 'S' },
        { id: 11, prototypeId: 'fast-transport-belt', tx: 5, ty: 6, dir: 'S' },
        { id: 12, prototypeId: 'medium-electric-pole', tx: 3, ty: 1, dir: 'N' },
        { id: 13, prototypeId: 'medium-electric-pole', tx: 7, ty: 3, dir: 'N' },
        { id: 14, prototypeId: 'fast-transport-belt', tx: 0, ty: 0, dir: 'E' },
        { id: 15, prototypeId: 'fast-inserter', tx: 0, ty: 1, dir: 'N' }
      ],
      inputs: [{ id: 'in-chunk', itemId: 'metallic-asteroid-chunk', isFluid: false, ratePerSec: 0.7, laneCount: 1, side: 'top', offsetTile: 0 }],
      outputs: [{ id: 'out-ore', itemId: 'iron-ore', isFluid: false, ratePerSec: 20.0, laneCount: 1, side: 'bottom', offsetTile: 5 }],
      production: [
        {
          id: 'cr1', recipeId: 'metallic-asteroid-crushing', machineId: 'crusher',
          exactMachineCount: 2, ceilMachineCount: 2,
          inputs: [{ itemId: 'metallic-asteroid-chunk', ratePerSec: 1.0, isFluid: false }],
          outputs: [
            { itemId: 'iron-ore', ratePerSec: 20.0, isFluid: false },
            { itemId: 'metallic-asteroid-chunk', ratePerSec: 0.3, isFluid: false }
          ]
        }
      ]
    };
    // Verify the encoder actually crossed the filter splitter and capped bulk-inserter 7 to fast-inserter belt rate (2.3/s).
    const encoded = encodeValidatorInput(cleanBp, catalog);
    const armIndex = cleanBp.entities.findIndex((e) => e.id === 7);
    expect(armIndex).toBeGreaterThanOrEqual(0);
    // Header has 16 ints + locale ranks (0 floats); recipes come before entityFloats.
    // Find exact floatAt for arm 7 by checking entityFloats stride (7 floats per entity, starting after recipe floats).
    const recipeFloats = encoded.recipes.reduce((sum, rid) => {
      const r = catalog.getRecipe(rid);
      return sum + 1 + r.ingredients.length + 2 * r.results.length;
    }, 0);
    const beltRate7 = encoded.floats[recipeFloats + 7 * armIndex + 1];
    expect(beltRate7, 'bulk-inserter 7 past filter splitter must be capped to 2.3/s').toBeCloseTo(2.3, 6);

    const tsIssues = createStampValidation().run(cleanBp, catalog);
    if (wasm) {
      const wasmIssues = createStampValidation(createWasmValidatorKernel(wasm)).run(cleanBp, catalog);
      expect(wasmIssues, 'catalyst splitter stackSize=1 TS vs WASM parity').toEqual(tsIssues);
    }
  });
});
