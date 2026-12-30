import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildRailwayStation, createRailwayValidation, renderGridToAscii
} from '@fbs/engine';
import type { RailwayStationRequest } from '@fbs/engine';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const request: RailwayStationRequest = { station: 'Plates', mode: 'load', itemId: 'iron-plate' };
const truth = JSON.parse(readFileSync(new URL('../fixtures/signals.json', import.meta.url), 'utf8')).stoppedTrain;

describe('eastbound 1 + N city-block station', () => {
  it.each(['load', 'unload'] as const)('checks the %s banks against the actual stopped wagon', mode => {
    const bp = buildRailwayStation(catalog, { ...request, mode });
    const ascii = renderGridToAscii(bp, catalog);
    const loading = mode === 'load';
    expect(ascii).toEqual([
      loading ? '..vvvvvv........' : '..^^^^^^........',
      loading ? '..↓↓↓↓↓↓........' : '..↑↑↑↑↑↑........',
      '..CCCCCC........',
      loading ? '.P↓↓↓↓↓↓P.....P.' : '.P↑↑↑↑↑↑P.....P.',
      '================',
      '================',
      '.!............TT',
      '..............TT'
    ].join('\n'));
    const stop = bp.entities.find(e => e.station)!;
    const signal = bp.rails!.find(e => e.prototypeId === 'rail-signal')!;
    const cargoX = stop.tx + 1 + truth.cargoWagon.x - truth.stop.x;
    expect(bp.ports!.map(p => p.tx)).toEqual(Array.from({ length: 6 }, (_, index) => cargoX - 3 + index));
    expect(signal.direction).toBe(truth.entrySignal.direction);
    // The entrance can move by whole rail steps. The side and phase must stay the same.
    const offset = signal.tx + 0.5 - (stop.tx + 1) - (truth.entrySignal.position.x - truth.stop.x);
    expect(offset % 2).toBe(0);
    expect(signal.ty + 0.5 - (stop.ty + 1)).toBe(truth.entrySignal.position.y - truth.stop.y);
    expect(createRailwayValidation({ ...request, mode }).run(bp, catalog)).toEqual([]);
  });

  for (const wagonCount of [1, 2, 4, 8]) {
    it.each(['load', 'unload'] as const)(`preserves the %s station for ${wagonCount} wagons`, mode => {
      const options = { ...request, mode, wagonCount, itemId: 'iron-ore', beltTier: 'red' as const };
      const pipeline = createRailwayValidation(options);
      const bp = buildRailwayStation(catalog, options);
      const ascii = renderGridToAscii(bp, catalog);
      expect(ascii.split('\n')[4]).toEqual('='.repeat(bp.width));
      expect(bp.snapToGrid).toEqual({ width: bp.width, height: bp.height, absolute: true });
      expect(bp.width % 2).toBe(0);
      expect(bp.height % 2).toBe(0);
      const rails = bp.rails!.filter(r => r.prototypeId === 'straight-rail');
      expect(rails[0]!.tx + bp.width - rails.at(-1)!.tx).toBe(2);
      expect(bp.ports).toHaveLength(6 * wagonCount);
      for (const p of bp.ports!) {
        expect(p).toMatchObject({ resourceId: options.itemId, direction: mode === 'load' ? 'in' : 'out',
          ty: 0, capacity: catalog.getBeltThroughput('red') });
        expect(p.ratePerSecond).toBeGreaterThan(0);
        expect(p.ratePerSecond).toBeLessThanOrEqual(p.capacity / 2);
      }
      const pitch = catalog.getRailway('cargo-wagon')!.rollingStock!.lengthTiles;
      for (const [index, port] of bp.ports!.entries()) {
        if (index >= 6) expect(port.tx - bp.ports![index - 6]!.tx).toEqual(pitch);
      }
      expect(pipeline.run(bp, catalog)).toEqual([]);
      const encoded = codec.encode(bp, catalog);
      expect(codec.encode(buildRailwayStation(catalog, options), catalog)).toBe(encoded);
      const imported = codec.fromDto(codec.decode(encoded), catalog);
      expect(imported.entities).toEqual(bp.entities);
      expect(imported.rails).toEqual(bp.rails);
      expect(imported.snapToGrid).toEqual(bp.snapToGrid);
      expect(renderGridToAscii(imported, catalog)).toEqual(ascii);
      expect(pipeline.run(imported, catalog)).toEqual([]);
      expect(codec.decode(codec.encode(imported, catalog))).toEqual(codec.decode(encoded));
    });
  }

  it('rejects invalid station requests before construction', () => {
    for (const invalid of [{ station: '  ' }, { itemId: 'crude-oil' }, { itemId: 'water' },
      { wagonCount: 0 }, { wagonCount: 1.5 }, { wagonCount: Infinity }]) {
      expect(() => buildRailwayStation(catalog, { ...request, ...invalid })).toThrow();
    }
  });
});
