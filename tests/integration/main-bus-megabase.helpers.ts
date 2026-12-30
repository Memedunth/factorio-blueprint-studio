/**
 * Shared data and checks for the "Main Bus Megabase & Superblocks" tests. The tests are split into several files so
 * that CI can run them on different runners; the checks themselves are the same.
 */
import { expect } from 'vitest';
import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, ThroughputValidationRule } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { CardinalDir, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

export const catalog = new VanillaCatalog();
export const engine = new EngineOrchestrator();
export const codec = new BlueprintCodec();
export const validation = createStampValidation();
const step: Record<CardinalDir, readonly [number, number]> = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] };

export const beaconRedOptions: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0',
  beltTier: 'red',
  furnaceTier: 'electric',
  assemblerTier: 3,
  outputMode: 'blueprint-book',
  modulePreset: 'beaconed-t3',
  optimizationProfile: 'compact'
};

export const scienceTargets = vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 1 }));

export function checkBeltSpans(bp: CompactBlueprint, firstAdded: number) {
  const starts = bp.entities.filter(({ undergroundType }) => undergroundType === 'input');
  const conveyors = new Map(bp.entities.filter(({ undergroundType }) => undergroundType).map((e) => [`${e.tx},${e.ty}`, e]));
  const spans = new Map<string, number>();
  for (const e of starts) {
    const [dx, dy] = step[e.dir];
    const max = (catalog.getEntity(e.prototypeId).maxUndergroundDistance ?? 0) + 1;
    const length = Array.from({ length: max }, (_, i) => i + 1).find((offset) => {
      const partner = conveyors.get(`${e.tx + dx * offset},${e.ty + dy * offset}`);
      return partner?.dir === e.dir && partner.prototypeId === e.prototypeId;
    });
    expect(length, `underground belt #${e.id} at (${e.tx},${e.ty}) dir=${e.dir}`).toBeDefined();
    expect(conveyors.get(`${e.tx + dx * length!},${e.ty + dy * length!}`)?.undergroundType).toBe('output');
    for (let offset = 0; offset <= length!; offset++) {
      const slot = `${e.tx + dx * offset},${e.ty + dy * offset}:${dx === 0 ? 'vertical' : 'horizontal'}:${e.prototypeId}`;
      const previous = spans.get(slot);
      if (e.id >= firstAdded || (previous !== undefined && previous >= firstAdded)) expect(previous).toBeUndefined();
      spans.set(slot, e.id);
    }
  }
}

export function checkFluidSegmentBounds(bp: SpatialBlueprintIR) {
  const issues = new ThroughputValidationRule().validate(bp, catalog);
  expect(issues.filter(({ code }) => code === 'THROUGHPUT_PIPE_SEGMENT')).toEqual([]);
}

export function expectRoundTrip(bp: CompactBlueprint, blueprintString: string) {
  const dto = codec.decode(blueprintString);
  expect(codec.fromDto(dto, catalog).entities).toEqual(bp.entities);
  expect(dto.blueprint.wires).toEqual([
    ...(bp.powerConnections ?? []).map(([from, to]) => [from, 5, to, 5]),
    ...(bp.wires ?? [])
  ]);
  return dto;
}

export const steelNoneBase: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0',
  beltTier: 'yellow',
  furnaceTier: 'steel',
  assemblerTier: 2,
  outputMode: 'blueprint-book',
  modulePreset: 'none'
};
export const expectCleanSteelBus = async (label: string, intent: ProductionIntent) => {
  const { artifact, trace } = await engine.run(intent, catalog);
  expect(artifact.mode, label).toBe('main-bus');
  expect(trace.issues.filter(({ severity }) => severity === 'error'), label).toEqual([]);
  const bp = artifact.blocks[0]!.spatial as CompactBlueprint;
  expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error'), label).toEqual([]);
  const firstAdded = 1 + bp.composition.blocks.reduce((sum, b) => sum + b.entityCount, 0);
  checkBeltSpans(bp, firstAdded);
  checkFluidSegmentBounds(bp);
  expectRoundTrip(bp, artifact.blueprintString);
};
