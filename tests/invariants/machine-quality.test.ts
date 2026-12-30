import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import {
  BlueprintCodec,
  createStampValidation,
  entityPrototype,
  LaneFlowValidationRule,
  materialKey,
  PowerCoverageRule,
  SteadyStateOverdrawRule,
  ThroughputValidationRule,
  ValidationPipeline,
  ValidatorKernel
} from '@fbs/engine';
import type { PlacedEntity, ProductionNode, QualityId, SpatialBlueprintIR } from '@fbs/ir';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

const wasm = loadValidatorsModule();
const validatorFactory = wasm ? createWasmValidatorKernel(wasm) : undefined;

const root = path.resolve(__dirname, '../..');
const qualityString = readFileSync(path.join(root, 'tests/fixtures/quality.txt'), 'utf8').trim();
const qualityFixture = JSON.parse(readFileSync(path.join(root, 'tests/fixtures/quality.json'), 'utf8')) as {
  qualityProbes: {
    moduleEffects: Record<string, Record<QualityId, {
      speed: number; productivity: number; consumption: number; pollution: number; quality: number;
    }>>;
    entityProbes: Record<QualityId, {
      assemblerCraftingSpeed: number;
      mediumPoleSupply: number;
      mediumPoleWire: number;
      substationSupply: number;
      substationWire: number;
      beaconDistributionEffectivity: number;
      beaconEnergyUsagePerTick: number;
      beaconSupplyArea: number;
      biolabSpeed: number;
      biolabDrainPercent: number;
      stackInserterRotationSpeed: number;
      stackInserterExtensionSpeed: number;
    }>;
    blueprintEntities: Array<{
      entity_number: number;
      name: string;
      quality?: QualityId;
      filter?: { name: string; quality?: QualityId; comparator?: string };
      recipe_quality?: QualityId;
      items?: Array<{ id: { name: string; quality?: QualityId } }>;
    }>;
  };
};

const TIERS: readonly QualityId[] = ['normal', 'uncommon', 'rare', 'epic', 'legendary'];

describe('Quality codec, catalog scaling, and validator parity', () => {
  it('round-trips real Factorio 2.1.25 quality fixture losslessly through BlueprintCodec', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const codec = new BlueprintCodec();
    const decoded = codec.fromDto(codec.decode(qualityString), catalog);
    expect(decoded.entities).toHaveLength(qualityFixture.qualityProbes.blueprintEntities.length);

    const byName = new Map(decoded.entities.map((e) => [e.prototypeId, e]));
    expect(byName.get('express-splitter')?.quality).toBe('uncommon');
    expect(byName.get('express-splitter')?.splitterFilterItemId).toBe('iron-plate');
    expect(byName.get('express-splitter')?.splitterFilterQuality).toBe('rare');
    expect(byName.get('assembling-machine-3')?.quality).toBe('epic');
    expect(byName.get('assembling-machine-3')?.recipeQuality).toBe('rare');
    expect(byName.get('assembling-machine-3')?.items).toEqual(qualityFixture.qualityProbes.blueprintEntities[1]!.items);
    expect(byName.get('stack-inserter')?.quality).toBe('rare');
    expect(byName.get('beacon')?.quality).toBe('legendary');
    expect(byName.get('beacon')?.items).toEqual(qualityFixture.qualityProbes.blueprintEntities[3]!.items);
    expect(byName.get('biolab')?.quality).toBe('uncommon');
    expect(byName.get('medium-electric-pole')?.quality).toBe('rare');
    expect(byName.get('substation')?.quality).toBe('legendary');

    const reencoded = codec.encode(decoded, catalog);
    const redecoded = codec.fromDto(codec.decode(reencoded), catalog);
    expect(redecoded.entities).toEqual(decoded.entities);
    expect(redecoded.powerConnections).toEqual(decoded.powerConnections);

    // Normal quality is omitted on encode.
    const normalBp: SpatialBlueprintIR = {
      id: 'normal-omit',
      label: 'normal-omit',
      width: 3,
      height: 3,
      entities: [{
        id: 1,
        prototypeId: 'assembling-machine-3',
        tx: 0,
        ty: 0,
        dir: 'N',
        quality: 'normal',
        recipeId: 'iron-gear-wheel',
        recipeQuality: 'normal',
        items: [{ id: { name: 'speed-module-3', quality: 'normal' }, items: { in_inventory: [{ inventory: 4, stack: 0 }] } }]
      }],
      inputs: [],
      outputs: [],
      powerConnections: []
    };
    const normalRoundTrip = codec.fromDto(codec.decode(codec.encode(normalBp, catalog)), catalog);
    expect(normalRoundTrip.entities[0]!.quality).toBeUndefined();
    expect(normalRoundTrip.entities[0]!.recipeQuality).toBe('normal');
    expect(normalRoundTrip.entities[0]!.items?.[0]?.id.quality).toBe('normal');
  });

  it('matches live Factorio 2.1.25 qualityProbes for all 5 quality tiers', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const { moduleEffects, entityProbes } = qualityFixture.qualityProbes;

    for (const [moduleId, byQuality] of Object.entries(moduleEffects)) {
      for (const tier of TIERS) {
        const expected = byQuality[tier];
        const actual = catalog.getModuleEffectsOfQuality!(moduleId, tier);
        expect(actual.speed ?? 0, `${moduleId} ${tier} speed`).toBeCloseTo(expected.speed, 6);
        expect(actual.productivity ?? 0, `${moduleId} ${tier} productivity`).toBeCloseTo(expected.productivity, 6);
        expect(actual.consumption ?? 0, `${moduleId} ${tier} consumption`).toBeCloseTo(expected.consumption, 6);
        // `machine.effects.quality` in Factorio clamps negative quality to 0; data-raw keeps the -0.025 penalty on speed-module-3.
        const expectedQuality = moduleId === 'speed-module-3' ? -0.025 : expected.quality;
        expect(actual.quality ?? 0, `${moduleId} ${tier} quality`).toBeCloseTo(expectedQuality, 6);
      }
    }

    const normalStack = catalog.getEntityOfQuality!('stack-inserter', 'normal');
    for (const tier of TIERS) {
      const probe = entityProbes[tier];
      const asm = catalog.getEntityOfQuality!('assembling-machine-3', tier);
      const bio = catalog.getEntityOfQuality!('biolab', tier);
      const pole = catalog.getEntityOfQuality!('medium-electric-pole', tier);
      const sub = catalog.getEntityOfQuality!('substation', tier);
      const beacon = catalog.getEntityOfQuality!('beacon', tier);
      const arm = catalog.getEntityOfQuality!('stack-inserter', tier);

      expect(asm.craftingSpeed, `asm ${tier}`).toBeCloseTo(probe.assemblerCraftingSpeed, 6);
      expect(bio.craftingSpeed, `biolab ${tier}`).toBeCloseTo(probe.biolabSpeed, 6);
      expect(bio.sciencePackDrainRate, `biolab drain ${tier}`).toBeCloseTo(probe.biolabDrainPercent / 100, 6);
      expect(pole.powerSupplyRadius, `pole supply ${tier}`).toBeCloseTo(probe.mediumPoleSupply, 6);
      expect(pole.wireReach, `pole wire ${tier}`).toBeCloseTo(probe.mediumPoleWire, 6);
      expect(sub.powerSupplyRadius, `sub supply ${tier}`).toBeCloseTo(probe.substationSupply, 6);
      expect(sub.wireReach, `sub wire ${tier}`).toBeCloseTo(probe.substationWire, 6);
      expect(beacon.beaconProfile?.distributionEffectivity, `beacon dist ${tier}`).toBeCloseTo(probe.beaconDistributionEffectivity, 6);
      expect(beacon.beaconProfile?.supplyRadius, `beacon area ${tier}`).toBeCloseTo(probe.beaconSupplyArea, 6);
      // Beacon energy_usage_per_tick * 60 / 1000 = kW.
      expect(beacon.electricPowerKW, `beacon kW ${tier}`).toBeCloseTo((probe.beaconEnergyUsagePerTick * 60) / 1000, 2);
      // Inserter speed scales linearly with quality multiplier relative to normal.
      const mult = probe.stackInserterRotationSpeed / entityProbes.normal.stackInserterRotationSpeed;
      expect(arm.beltItemsPerSecond, `stack-inserter belt ${tier}`).toBeCloseTo(normalStack.beltItemsPerSecond! * mult, 5);
      expect(arm.directItemsPerSecond, `stack-inserter direct ${tier}`).toBeCloseTo(normalStack.directItemsPerSecond! * mult, 5);
    }

    // Helper matches catalog.getEntityOfQuality.
    expect(entityPrototype(catalog, { prototypeId: 'beacon', quality: 'legendary' }).beaconProfile?.distributionEffectivity)
      .toBeCloseTo(2.5, 6);
    expect(entityPrototype(catalog, { prototypeId: 'beacon', quality: 'normal' }).beaconProfile?.distributionEffectivity)
      .toBeCloseTo(1.5, 6);
  });

  it('normalizes materialKey so absent and normal quality match', () => {
    expect(materialKey({ itemId: 'iron-plate' })).toBe('iron-plate');
    expect(materialKey({ itemId: 'iron-plate', quality: 'normal' })).toBe('iron-plate');
    expect(materialKey({ itemId: 'iron-plate', quality: 'rare' })).toBe('iron-plate@rare');
    expect(materialKey({ itemId: 'steam', temperature: 500 })).toBe('steam#500');
    expect(materialKey({ itemId: 'iron-plate', quality: 'epic', temperature: 165 })).toBe('iron-plate@epic#165');
  });

  it('PowerCoverageRule respects quality supply radius of medium electric poles', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const rule = new ValidationPipeline([new PowerCoverageRule()]);
    const makeBp = (poleQuality: QualityId | undefined): SpatialBlueprintIR => ({
      id: `pole-reach-${poleQuality ?? 'default'}`,
      label: 'pole-reach',
      width: 16,
      height: 6,
      entities: [
        { id: 1, prototypeId: 'medium-electric-pole', tx: 0, ty: 2, dir: 'N', ...(poleQuality && { quality: poleQuality }) },
        { id: 2, prototypeId: 'assembling-machine-3', tx: 7, ty: 1, dir: 'N', recipeId: 'iron-gear-wheel' }
      ],
      inputs: [],
      outputs: [],
      powerConnections: []
    });
    // Distance from pole center (0.5, 2.5) to assembler left edge x=7 is 6.5 tiles.
    // Normal supply radius 3.5 misses it; legendary supply radius 8.5 covers it.
    expect(rule.run(makeBp(undefined), catalog).filter((i) => i.code === 'POWER_COVERAGE')).toHaveLength(1);
    expect(rule.run(makeBp('legendary'), catalog).filter((i) => i.code === 'POWER_COVERAGE')).toHaveLength(0);
  });

  it('validator throughput, lane flow, steady state, and Rust kernel respect quality machine speed & beacon effectivity', async () => {
    const catalog = await loadSpaceAgeCatalog();
    // iron-gear-wheel: 2 iron-plate -> 1 gear in 0.5 s.
    // Normal assembling-machine-3 (speed 1.25): 2.5 gear/s (5.0 iron-plate/s).
    // Legendary assembling-machine-3 (speed 3.125): 6.25 gear/s (12.5 iron-plate/s).
    // Target 5.0 gear/s (10.0 iron-plate/s) needs 2.0 normal OR 0.8 legendary machines.
    const node: ProductionNode = {
      id: 'gear-quality',
      recipeId: 'iron-gear-wheel',
      machineId: 'assembling-machine-3',
      machineQuality: 'legendary',
      exactMachineCount: 0.8,
      ceilMachineCount: 1,
      inputs: [{ itemId: 'iron-plate', isFluid: false, ratePerSec: 10 }],
      outputs: [{ itemId: 'iron-gear-wheel', isFluid: false, ratePerSec: 5 }]
    };
    const buildGearBp = (quality: QualityId | undefined, inserterQuality?: QualityId, beaconQuality?: QualityId): SpatialBlueprintIR => {
      const entities: PlacedEntity[] = [
        // Input belt carrying iron-plate west->east on y=0.
        { id: 1, prototypeId: 'express-transport-belt', tx: 0, ty: 0, dir: 'E' },
        { id: 2, prototypeId: 'express-transport-belt', tx: 1, ty: 0, dir: 'E' },
        { id: 3, prototypeId: 'express-transport-belt', tx: 2, ty: 0, dir: 'E' },
        // Two bulk inserters feeding assembler (dir N picks from N=y0, drops to S=y2).
        { id: 4, prototypeId: 'bulk-inserter', tx: 1, ty: 1, dir: 'N', ...(inserterQuality && { quality: inserterQuality }) },
        { id: 5, prototypeId: 'bulk-inserter', tx: 2, ty: 1, dir: 'N', ...(inserterQuality && { quality: inserterQuality }) },
        // Assembler at (1..3, 2..4).
        {
          id: 6, prototypeId: 'assembling-machine-3', tx: 1, ty: 2, dir: 'N',
          recipeId: 'iron-gear-wheel', ...(quality && { quality })
        },
        // Output bulk inserter (dir N picks from N=y4, drops to S=y6) -> belt on y=6 to right edge x=7.
        { id: 7, prototypeId: 'bulk-inserter', tx: 2, ty: 5, dir: 'N', ...(inserterQuality && { quality: inserterQuality }) },
        { id: 8, prototypeId: 'express-transport-belt', tx: 2, ty: 6, dir: 'E' },
        { id: 9, prototypeId: 'express-transport-belt', tx: 3, ty: 6, dir: 'E' },
        { id: 12, prototypeId: 'express-transport-belt', tx: 4, ty: 6, dir: 'E' },
        { id: 13, prototypeId: 'express-transport-belt', tx: 5, ty: 6, dir: 'E' },
        { id: 14, prototypeId: 'express-transport-belt', tx: 6, ty: 6, dir: 'E' },
        { id: 15, prototypeId: 'express-transport-belt', tx: 7, ty: 6, dir: 'E' },
        // Medium pole covering everything.
        { id: 10, prototypeId: 'medium-electric-pole', tx: 0, ty: 3, dir: 'N', quality: 'legendary' }
      ];
      if (beaconQuality) {
        entities.push({
          id: 11, prototypeId: 'beacon', tx: 4, ty: 2, dir: 'N', quality: beaconQuality,
          items: [{ id: { name: 'speed-module-3', quality: beaconQuality }, items: { in_inventory: [{ inventory: 1, stack: 0 }, { inventory: 1, stack: 1 }] } }]
        });
      }
      return {
        id: 'gear-quality-bp',
        label: 'gear-quality-bp',
        width: 8,
        height: 7,
        entities,
        inputs: [{ id: 'in-iron', itemId: 'iron-plate', isFluid: false, ratePerSec: 10, side: 'left', offsetTile: 0, laneCount: 1 }],
        outputs: [{ id: 'out-gear', itemId: 'iron-gear-wheel', isFluid: false, ratePerSec: 5, side: 'right', offsetTile: 6, laneCount: 1 }],
        powerConnections: [],
        production: [node]
      };
    };

    const tsPipe = new ValidationPipeline([
      new ThroughputValidationRule(),
      new LaneFlowValidationRule(),
      new SteadyStateOverdrawRule()
    ]);
    const normalErrors = tsPipe.run(buildGearBp(undefined), catalog).filter((i) => i.severity === 'error');
    const legendaryTsErrors = tsPipe.run(buildGearBp('legendary', 'legendary'), catalog).filter((i) => i.severity === 'error');

    expect(normalErrors.some((i) => i.code.startsWith('THROUGHPUT_'))).toBe(true);
    expect(legendaryTsErrors).toEqual([]);

    if (validatorFactory) {
      const kernel = new ValidatorKernel(validatorFactory);
      const rsPipe = new ValidationPipeline([
        new ThroughputValidationRule(kernel),
        new LaneFlowValidationRule(kernel),
        new SteadyStateOverdrawRule(kernel)
      ]);
      const legendaryRsErrors = rsPipe.run(buildGearBp('legendary', 'legendary'), catalog).filter((i) => i.severity === 'error');
      expect(legendaryRsErrors).toEqual([]);

      const fullTs = createStampValidation().run(buildGearBp('normal', 'legendary', 'legendary'), catalog).filter((i) => i.severity === 'error');
      const fullRs = createStampValidation(validatorFactory).run(buildGearBp('normal', 'legendary', 'legendary'), catalog).filter((i) => i.severity === 'error');
      expect(fullTs.map((i) => i.code).sort()).toEqual(fullRs.map((i) => i.code).sort());
    }
  });
});
