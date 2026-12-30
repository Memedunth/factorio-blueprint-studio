import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BasicAssemblerStamp, BeaconRowStamp, ChemicalPlantStamp, CompactFluidAssemblerStamp, ComplexAssemblerStamp,
  DirectInsertionCircuitStamp, DoubleSidedChemicalPlantStamp, LinearProductionSolver, OilRefineryStamp,
  SimpleSegmenter, SmelterStamp
} from '@fbs/engine';
import type { CardinalDir, ProductionIntent } from '@fbs/ir';

const catalog = new VanillaCatalog();
const solver = new LinearProductionSolver();
const segmenter = new SimpleSegmenter();
const opposite: Record<CardinalDir, CardinalDir> = { N: 'S', E: 'W', S: 'N', W: 'E' };
const stamps = [
  new SmelterStamp(), new BasicAssemblerStamp(), new ComplexAssemblerStamp(), new CompactFluidAssemblerStamp(),
  new ChemicalPlantStamp(), new DoubleSidedChemicalPlantStamp(), new OilRefineryStamp(),
  new DirectInsertionCircuitStamp(), new BeaconRowStamp()
];

describe('physical BlockPort perimeters', () => {
  it('checks compatible candidates from every built-in stamp, including unselected variants', async () => {
    const covered = new Set<string>();
    const cases: Array<[string, number, Partial<ProductionIntent['options']>]> = [
      ['electronic-circuit', 15, {}],
      ['electronic-circuit', 4, { assemblerTier: 1 }],
      ['electronic-circuit', 8, { optimizationProfile: 'cheap', beltTier: 'red' }],
      ['plastic-bar', 30, {}],
      ['advanced-circuit', 2, {}],
      ['processing-unit', 2, {}],
      ['processing-unit', 2, { beltTier: 'blue', assemblerTier: 3, furnaceTier: 'electric', modulePreset: 'beaconed-t3' }]
    ];
    for (const [itemId, ratePerSec, options] of cases) {
      const intent: ProductionIntent = {
        targets: [{ itemId, ratePerSec }],
        options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel',
          assemblerTier: 2, outputMode: 'blueprint-book', ...options }
      };
      const graph = await solver.solve(intent, catalog);
      for (const block of segmenter.segment(graph, intent, catalog).blocks) {
        const candidates = options.modulePreset === 'beaconed-t3'
          ? stamps.filter((stamp) => stamp instanceof BeaconRowStamp || stamp instanceof SmelterStamp)
          : stamps;
        for (const stamp of candidates.filter((candidate) => candidate.score(block, { catalog, intent }) > 0)) {
          const bp = stamp.build(block, { catalog, intent });
          covered.add(stamp.id);
          const ports = bp.ports!;
          expect(ports.length, `${stamp.id}/${block.id}`).toBe(bp.inputs.length + bp.outputs.length);
          expect(new Set(ports.map(({ id }) => id)).size).toBe(ports.length);
          for (const port of ports) {
            const { tx, ty, side, direction, ratePerSecond, capacity, kind, id } = port;
            expect(Number.isInteger(tx) && Number.isInteger(ty), id).toBe(true);
            expect(tx).toBeGreaterThanOrEqual(0);
            expect(tx).toBeLessThan(bp.width);
            expect(ty).toBeGreaterThanOrEqual(0);
            expect(ty).toBeLessThan(bp.height);
            expect({ N: ty === 0, E: tx === bp.width - 1, S: ty === bp.height - 1, W: tx === 0 }[side]).toBe(true);
            expect(ratePerSecond).toBeGreaterThan(0);
            expect(ratePerSecond).toBeLessThanOrEqual(capacity + 1e-7);
            const entity = bp.entities.find((e) => e.tx === tx && e.ty === ty);
            expect(entity, id).toBeDefined();
            const prototype = catalog.getEntity(entity!.prototypeId);
            if (kind === 'fluid') {
              expect(['pipe', 'underground-pipe']).toContain(prototype.category);
              if (prototype.category === 'underground-pipe') expect(entity!.dir).toBe(side);
            } else {
              expect(['belt', 'underground-belt']).toContain(prototype.category);
              expect(entity!.dir).toBe(direction === 'out' ? side : opposite[side]);
              expect(capacity).toBe(catalog.getBeltThroughput(intent.options.beltTier));
              if (prototype.category === 'underground-belt') {
                expect(entity!.undergroundType).toBe(direction === 'in' ? 'input' : 'output');
              }
            }
          }
        }
      }
    }
    expect([...covered].sort()).toEqual(stamps.map(({ id }) => id).sort());
  });
});
