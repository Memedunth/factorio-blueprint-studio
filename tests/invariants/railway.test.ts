import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, buildRailwayStation, createRailwayValidation, rotateRailBlueprint } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const request = { station: 'Iron', mode: 'unload', itemId: 'iron-plate' } as const;
const base = buildRailwayStation(catalog, request);
const pipeline = createRailwayValidation(request);
const errors = (changes: Partial<SpatialBlueprintIR>) =>
  pipeline.run({ ...base, ...changes }, catalog).filter(issue => issue.severity === 'error').map(issue => issue.code);
const rails = base.rails!;
const first = rails[0]!;
const codec = new BlueprintCodec();

describe('railway validation', () => {
  it('detects collisions with buildings on a signal or track, but allows a train on a track', () => {
    for (const tile of [first, rails.at(-1)!]) {
      const obstruction = { id: 501, tx: tile.tx, ty: tile.ty, dir: 'N' as const, prototypeId: 'steel-chest' };
      expect(errors({ entities: [...base.entities, obstruction] })).toContain('RAILWAY_OVERLAP');
    }
    const stock = { id: 501, prototypeId: 'locomotive', center: { x: 12, y: 5 }, orientation: 0.25 };
    expect(errors({ rollingStock: [stock] })).toEqual([]);
    expect(errors({ rollingStock: [{ ...stock, orientation: 0 }] })).toContain('RAILWAY_STOCK');
    expect(errors({ rollingStock: [{ ...stock, center: { x: 12, y: 4.5 } }] })).toContain('RAILWAY_STOCK');
    expect(errors({ rollingStock: [{ ...stock, center: { x: 12, y: 1 } }] })).toContain('RAILWAY_STOCK');
    expect(errors({ rollingStock: [stock, { ...stock, id: 502 }] })).toContain('RAILWAY_OVERLAP');
  });

  it('rejects invalid directions, odd offsets, off-grid tiles, duplicate IDs and repeated track', () => {
    expect(errors({ rails: [{ ...first, direction: 1 }, ...rails.slice(1)] })).toContain('RAILWAY_PROTOTYPE');
    expect(errors({ rails: [{ ...first, tx: 1 }, ...rails.slice(1)] })).toContain('RAILWAY_GRID');
    for (const tx of [-2, 0.5, base.width]) {
      expect(errors({ rails: [{ ...first, tx }, ...rails.slice(1)] })).toContain('RAILWAY_BOUNDS');
    }
    expect(errors({ rails: [...rails, { ...first, id: 501 }] })).toContain('RAILWAY_OVERLAP');
    expect(errors({ rails: [{ ...first, id: base.entities[0]!.id }, ...rails.slice(1)] })).toContain('RAILWAY_REFERENCE');
  });

  it('requires an uninterrupted eastbound track, the aligned stop and entry signal', () => {
    expect(errors({ rails: rails.filter(r => r.tx !== 6) })).toContain('RAILWAY_STATION');
    expect(errors({ rails: rails.filter(r => r.prototypeId !== 'rail-signal') })).toContain('RAILWAY_STATION');
    const signal = rails.find(r => r.prototypeId === 'rail-signal')!;
    expect(errors({ rails: [...rails, { ...signal, id: 501, tx: signal.tx + 2 }] })).toContain('RAILWAY_STATION');
    expect(errors({ rails: rails.map(r => r.prototypeId === 'rail-signal' ? { ...r, ty: 5 } : r) }))
      .toContain('RAILWAY_OVERLAP');
    expect(errors({ rails: rails.map(r => r.prototypeId === 'rail-signal' ? { ...r, direction: 4 } : r) }))
      .toContain('RAILWAY_STATION');
    expect(errors({ entities: base.entities.map(e => e.station ? { ...e, dir: 'W' } : e) })).toContain('RAILWAY_STOP');
    expect(errors({ snapToGrid: { width: base.width - 1, height: base.height } })).toContain('RAILWAY_STATION');
  });

  it('detects a reversed arm, missing buffer or disconnected stop', () => {
    expect(errors({ entities: base.entities.map(e => e.ty === 1 ? { ...e, dir: 'N' } : e) })).toContain('RAILWAY_STATION');
    for (const ty of [1, 3]) {
      expect(errors({ entities: base.entities.map(e => e.ty === ty && e.tx === 2
        ? { ...e, prototypeId: 'long-handed-inserter' } : e) })).toContain('RAILWAY_STATION');
    }
    expect(errors({ entities: base.entities.filter(e => e.ty !== 2) })).toContain('RAILWAY_STATION');
    expect(errors({ entities: base.entities.filter(e => e.ty !== 3 || e.tx !== 14) })).toContain('RAILWAY_STATION');
  });

  it('knows the parts of a station by their kind, not by their names', () => {
    // The same game with renamed wagon, track, signal and arm.
    const renamed: Record<string, string> = {
      'cargo-wagon': 'my-wagon', 'straight-rail': 'my-track', 'rail-signal': 'my-signal', 'bulk-inserter': 'my-arm'
    };
    const original = Object.fromEntries(Object.entries(renamed).map(([from, to]) => [to, from]));
    const hidden = <T extends { id: string }>(id: string, find: (id: string) => T): T => {
      if (renamed[id]) throw new Error(`Unknown prototype ${id}`);
      return original[id] ? { ...find(original[id]), id } : find(id);
    };
    const other = new Proxy(catalog, {
      get(target, key) {
        if (key === 'getEntity') return (id: string) => hidden(id, (known) => target.getEntity(known));
        if (key === 'getRailway') return (id: string) => renamed[id] ? undefined : original[id] ? { ...target.getRailway(original[id])!, id } : target.getRailway(id);
        if (key === 'listRailways') return () => target.listRailways().map((proto) => ({ ...proto, id: renamed[proto.id] ?? proto.id }));
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) as unknown : value;
      }
    });
    const rename = <T extends { prototypeId: string }>(item: T): T => ({ ...item, prototypeId: renamed[item.prototypeId] ?? item.prototypeId });
    for (const turns of [0, 1, 2, 3] as const) {
      const station = rotateRailBlueprint(base, catalog, turns);
      const bp = { ...station, entities: station.entities.map(rename), rails: station.rails!.map(rename) };
      expect(pipeline.run(bp, other).map(({ code, message }) => `${code} ${message}`)).toEqual([]);
    }
  });

  it('rejects an arm that is too slow for its port and an offset that takes the track off the two-tile grid', () => {
    const slow = base.entities.map((e) => e.ty === 1 ? { ...e, prototypeId: 'fast-inserter' } : e);
    expect(errors({ entities: slow })).toContain('RAILWAY_STATION');
    const snapToGrid = { ...base.snapToGrid!, positionRelativeToGrid: { tx: 2, ty: 4 } };
    expect(errors({ snapToGrid })).toEqual([]);
    for (const turns of [0, 1, 2, 3] as const) {
      const turned = rotateRailBlueprint(base, catalog, turns);
      const odd = { ...turned, snapToGrid: { ...turned.snapToGrid!, positionRelativeToGrid: { tx: 1, ty: 0 } } };
      expect(pipeline.run(odd, catalog).map(({ code }) => code)).toContain('RAILWAY_STATION');
    }
  });

  it('rejects broken couplings and schedules before a dangling ID can reach Factorio', () => {
    const rollingStock = [
      { id: 501, prototypeId: 'locomotive', center: { x: 12, y: 5 }, orientation: 0.25 },
      { id: 502, prototypeId: 'cargo-wagon', center: { x: 5, y: 5 }, orientation: 0.25 }
    ];
    const records = [{ station: request.station }];
    const stockConnections = [{ stockId: 501, backId: 502 }, { stockId: 502, frontId: 501 }];
    expect(errors({ rollingStock, stockConnections, trainSchedules: [{ locomotiveIds: [501], records }] })).toEqual([]);
    for (const changes of [
      { stockConnections: [{ stockId: 501, backId: 502 }] },
      { stockConnections: [{ stockId: 501, backId: 501 }] },
      { stockConnections: [{ stockId: 501, backId: 999 }] },
      { trainSchedules: [{ locomotiveIds: [502], records }] },
      { trainSchedules: [{ locomotiveIds: [999], records }] }
    ]) {
      expect(errors({ rollingStock, ...changes })).toContain('RAILWAY_REFERENCE');
      expect(() => codec.encode({ ...base, rollingStock, ...changes }, catalog)).toThrow();
    }
  });
});
