import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  buildRailwayStation,
  createRailwayValidation,
  findRailShapeSpec,
  getEntityFootprint,
  getRailBlockedTiles,
  getRailExtensions,
  getRailPrototypeType,
  RailConnectivityRule,
  RailwayRule,
  transformRailSpec,
} from '@fbs/engine';
import type { CardinalDir, PlacedRail, RailDirection, SignalDirection, SpatialBlueprintIR } from '@fbs/ir';
import type { FixtureTruth, RailGeometryProbe } from '../../tools/fixture-gen/src/fixtures.js';

const catalog = new VanillaCatalog();
const geometryTruth = (
  JSON.parse(readFileSync(new URL('../fixtures/rail-geometry.json', import.meta.url), 'utf8')) as FixtureTruth
).railGeometry as RailGeometryProbe;
const signalsTruth = JSON.parse(
  readFileSync(new URL('../fixtures/signals.json', import.meta.url), 'utf8'),
) as FixtureTruth;
const railsTruth = JSON.parse(
  readFileSync(new URL('../fixtures/rails.json', import.meta.url), 'utf8'),
) as FixtureTruth;
const stockTruth = JSON.parse(
  readFileSync(new URL('../fixtures/stock-on-curves.json', import.meta.url), 'utf8'),
) as {
  tracks: Array<{
    id: string;
    rails: Array<[prototypeId: string, direction: RailDirection, tx: number, ty: number]>;
    samples: Array<[stock: string, x: number, y: number, orientation: number, railIndexes: number[]]>;
  }>;
};

const NEXT_DIR: Readonly<Record<CardinalDir, CardinalDir>> = { N: 'E', E: 'S', S: 'W', W: 'N' };

function rotateBlueprintCW(bp: SpatialBlueprintIR, turns: number): SpatialBlueprintIR {
  let cur = bp;
  for (let t = 0; t < turns; t++) {
    const { width, height } = cur;
    cur = {
      ...cur,
      width: height,
      height: width,
      entities: cur.entities.map((e) => {
        const proto = catalog.getEntity(e.prototypeId);
        const { height: eh } = getEntityFootprint(proto, e.dir);
        return {
          ...e,
          tx: height - e.ty - eh,
          ty: e.tx,
          dir: proto.rotatable ? NEXT_DIR[e.dir] : e.dir,
        };
      }),
      rails: cur.rails?.map((r): PlacedRail => {
        const proto = catalog.getRailway(r.prototypeId)!;
        const size = proto.footprints![r.direction]!;
        if (proto.kind === 'rail') {
          const type = getRailPrototypeType(r.prototypeId, catalog)!;
          const tr = transformRailSpec(type, r.direction as RailDirection, 'rot90cw');
          return {
            ...r,
            tx: height - r.ty - size.height + tr.dtx,
            ty: r.tx + tr.dty,
            direction: tr.direction,
          };
        }
        return {
          ...r,
          tx: height - r.ty - size.height,
          ty: r.tx,
          direction: ((r.direction + 4) % 16) as SignalDirection,
        };
      }),
      snapToGrid: cur.snapToGrid && {
        ...cur.snapToGrid,
        width: cur.snapToGrid.height,
        height: cur.snapToGrid.width,
      },
    };
  }
  return cur;
}

function bpFromFixtureTruth(truth: FixtureTruth, id: string): SpatialBlueprintIR {
  const raw = truth.entities.map((e) => {
    const proto = catalog.getRailway(e.name)!;
    const dir = e.direction as SignalDirection;
    const size = proto.footprints![dir]!;
    return {
      id: e.entityNumber,
      prototypeId: e.name,
      tx: e.position.x - size.width / 2,
      ty: e.position.y - size.height / 2,
      direction: dir,
      size,
    };
  });
  const minX = Math.min(...raw.map((r) => r.tx));
  const minY = Math.min(...raw.map((r) => r.ty));
  const shiftX = minX < 0 ? -Math.floor(minX / 2) * 2 : 0;
  const shiftY = minY < 0 ? -Math.floor(minY / 2) * 2 : 0;
  const rails: PlacedRail[] = raw.map(({ id: rid, prototypeId, tx, ty, direction }) => ({
    id: rid,
    prototypeId,
    tx: tx + shiftX,
    ty: ty + shiftY,
    direction,
  }));
  const width = Math.max(...raw.map((r) => r.tx + shiftX + r.size.width)) + 2;
  const height = Math.max(...raw.map((r) => r.ty + shiftY + r.size.height)) + 2;
  return { id, label: id, width, height, entities: [], inputs: [], outputs: [], rails };
}

function codes(bp: SpatialBlueprintIR, options?: { requireConnected?: boolean }): string[] {
  return new RailwayRule(options).validate(bp, catalog).filter((i) => i.severity === 'error').map((i) => i.code);
}

function warningCodes(bp: SpatialBlueprintIR): string[] {
  return new RailwayRule().validate(bp, catalog).filter((i) => i.severity === 'warning').map((i) => i.code);
}

describe('curved rail collisions, signal slots, connectivity, and rotated stations', () => {
  it('detects building collisions on curved rail overhang tiles while allowing verified free corners', () => {
    const curve: PlacedRail = { id: 1, prototypeId: 'curved-rail-a', tx: 4, ty: 4, direction: 0 };
    const curveBp: SpatialBlueprintIR = {
      id: 'curve-col', label: 'curve-col', width: 12, height: 12,
      entities: [], inputs: [], outputs: [], rails: [curve],
    };

    // curved-rail-a:0 at (4,4) has footprint [4..6)x[4..8), and overhang blocked tiles at (3,3), (4,3), (3,4).
    for (const [tx, ty] of [[3, 3], [4, 3], [3, 4]] as const) {
      const chest = { id: 100, prototypeId: 'steel-chest', tx, ty, dir: 'N' as const };
      expect(codes({ ...curveBp, entities: [chest] }), `overhang (${tx},${ty})`).toContain('RAILWAY_OVERLAP');
    }

    // Verified free adjacent corners of curved-rail-a:0: (5,3) and (3,5), (3,6), (3,7).
    for (const [tx, ty] of [[5, 3], [3, 5], [3, 6], [3, 7]] as const) {
      const chest = { id: 100, prototypeId: 'steel-chest', tx, ty, dir: 'N' as const };
      expect(codes({ ...curveBp, entities: [chest] }), `free corner (${tx},${ty})`).toEqual([]);
    }

    // curved-rail-b:0 at (4,4) has 2x2 footprint [4..6)x[4..6) and overhang blocked tiles at (3,2) and (5,7).
    const curveB: PlacedRail = { id: 2, prototypeId: 'curved-rail-b', tx: 4, ty: 4, direction: 0 };
    const curveBBp: SpatialBlueprintIR = {
      id: 'curve-b-col', label: 'curve-b-col', width: 12, height: 12,
      entities: [], inputs: [], outputs: [], rails: [curveB],
    };
    expect(codes({
      ...curveBBp,
      entities: [{ id: 101, prototypeId: 'steel-chest', tx: 3, ty: 2, dir: 'N' }],
    })).toContain('RAILWAY_OVERLAP');
    expect(codes({
      ...curveBBp,
      entities: [{ id: 101, prototypeId: 'steel-chest', tx: 6, ty: 4, dir: 'N' }],
    })).toEqual([]);

    // Diagonal straight-rail (2 and 6) have 4x4 footprints with 8 verified free corner tiles inside the box.
    const diag2: PlacedRail = { id: 3, prototypeId: 'straight-rail', tx: 2, ty: 2, direction: 2 };
    const diag2Bp: SpatialBlueprintIR = {
      id: 'diag2', label: 'diag2', width: 8, height: 8,
      entities: [
        { id: 10, prototypeId: 'steel-chest', tx: 2, ty: 2, dir: 'N' }, // [0,0] inside 4x4
        { id: 11, prototypeId: 'steel-chest', tx: 5, ty: 5, dir: 'N' }, // [3,3] inside 4x4
        { id: 12, prototypeId: 'steel-chest', tx: 2, ty: 5, dir: 'N' }, // [0,3] inside 4x4
        { id: 13, prototypeId: 'steel-chest', tx: 5, ty: 2, dir: 'N' }, // [3,0] inside 4x4
      ],
      inputs: [], outputs: [], rails: [diag2],
    };
    expect(codes(diag2Bp)).toEqual([]);
    // Tile (4,3) -> [2,1] IS blocked by straight-rail:2.
    expect(codes({
      ...diag2Bp,
      entities: [{ id: 14, prototypeId: 'steel-chest', tx: 4, ty: 3, dir: 'N' }],
    })).toContain('RAILWAY_OVERLAP');

    const diag6: PlacedRail = { id: 4, prototypeId: 'straight-rail', tx: 2, ty: 2, direction: 6 };
    expect(codes({
      id: 'diag6', label: 'diag6', width: 8, height: 8,
      entities: [
        { id: 20, prototypeId: 'steel-chest', tx: 2, ty: 2, dir: 'N' },
        { id: 21, prototypeId: 'steel-chest', tx: 5, ty: 2, dir: 'N' },
        { id: 22, prototypeId: 'steel-chest', tx: 2, ty: 5, dir: 'N' },
        { id: 23, prototypeId: 'steel-chest', tx: 5, ty: 5, dir: 'N' },
      ],
      inputs: [], outputs: [], rails: [diag6],
    })).toEqual([]);
  });

  it('validates signal attachment slots, signal collisions, and floating signals', () => {
    // All 24 shapes + 80 signals from Factorio 2.1.25 signals fixture pass with 0 errors.
    const signalsBp = bpFromFixtureTruth(signalsTruth, 'signals');
    expect(codes(signalsBp)).toEqual([]);

    // All 64 isolated rails from rails fixture pass default RailwayRule with 0 errors.
    const railsBp = bpFromFixtureTruth(railsTruth, 'rails');
    expect(codes(railsBp)).toEqual([]);

    const curve: PlacedRail = { id: 1, prototypeId: 'curved-rail-a', tx: 4, ty: 4, direction: 0 };
    // Valid attached signal on curved-rail-a:0 back.inSignal (dtx=-1, dty=0, dir=15 -> (3,4,15)).
    expect(codes({
      id: 'sig-ok', label: 'sig-ok', width: 10, height: 10,
      entities: [], inputs: [], outputs: [],
      rails: [curve, { id: 2, prototypeId: 'rail-signal', tx: 3, ty: 4, direction: 15 }],
    })).toEqual([]);

    // Signal placed on blocked rail tile that is NOT a valid attachment slot -> RAILWAY_OVERLAP.
    expect(codes({
      id: 'sig-bad-tile', label: 'sig-bad-tile', width: 10, height: 10,
      entities: [], inputs: [], outputs: [],
      rails: [curve, { id: 2, prototypeId: 'rail-signal', tx: 3, ty: 3, direction: 15 }],
    })).toContain('RAILWAY_OVERLAP');

    // Off-track floating signal outside blockedSignalTiles -> not RAILWAY_OVERLAP, emits RAILWAY_SIGNAL_UNATTACHED.
    const floatingCodes = codes({
      id: 'sig-float', label: 'sig-float', width: 20, height: 20,
      entities: [], inputs: [], outputs: [],
      rails: [curve, { id: 2, prototypeId: 'rail-signal', tx: 16, ty: 16, direction: 0 }],
    });
    expect(floatingCodes).not.toContain('RAILWAY_OVERLAP');
    expect(floatingCodes).toContain('RAILWAY_SIGNAL_UNATTACHED');
  });

  it('allows legal rail crossings and branches while rejecting duplicate overlaps and misaligned ends', () => {
    const mk = (rails: PlacedRail[]): SpatialBlueprintIR => ({
      id: 'overlap', label: 'overlap', width: 16, height: 16,
      entities: [], inputs: [], outputs: [], rails,
    });

    // Cardinal 0 on 4 crossing.
    expect(codes(mk([
      { id: 1, prototypeId: 'straight-rail', tx: 4, ty: 4, direction: 0 },
      { id: 2, prototypeId: 'straight-rail', tx: 4, ty: 4, direction: 4 },
    ]))).toEqual([]);

    // Diagonal 2 on 6 crossings (both same box and shifted).
    expect(codes(mk([
      { id: 1, prototypeId: 'straight-rail', tx: 4, ty: 4, direction: 2 },
      { id: 2, prototypeId: 'straight-rail', tx: 4, ty: 4, direction: 6 },
    ]))).toEqual([]);
    expect(codes(mk([
      { id: 1, prototypeId: 'straight-rail', tx: 4, ty: 4, direction: 2 },
      { id: 2, prototypeId: 'straight-rail', tx: 6, ty: 4, direction: 6 },
    ]))).toEqual([]);

    // Shared-end Y-branch from straight-rail:0 front end.
    expect(codes(mk([
      { id: 1, prototypeId: 'straight-rail', tx: 4, ty: 6, direction: 0 },
      { id: 2, prototypeId: 'straight-rail', tx: 4, ty: 4, direction: 0 },
      { id: 3, prototypeId: 'curved-rail-a', tx: 4, ty: 2, direction: 0 },
      { id: 4, prototypeId: 'curved-rail-a', tx: 4, ty: 2, direction: 2 },
    ]))).toEqual([]);

    // Duplicate curved rail overlap -> RAILWAY_OVERLAP.
    expect(codes(mk([
      { id: 1, prototypeId: 'curved-rail-a', tx: 4, ty: 4, direction: 0 },
      { id: 2, prototypeId: 'curved-rail-a', tx: 4, ty: 4, direction: 0 },
    ]))).toContain('RAILWAY_OVERLAP');

    // curved-rail-a:0 and half-diagonal-rail:2 meet at (4, 3) with headings 15 and 9: the game places both, but no
    // train can pass, so it is a warning and not an error.
    const kink: PlacedRail[] = [
      { id: 1, prototypeId: 'curved-rail-a', tx: 4, ty: 4, direction: 0 },
      { id: 2, prototypeId: 'half-diagonal-rail', tx: 4, ty: 0, direction: 2 },
    ];
    expect(codes(mk(kink))).toEqual([]);
    expect(new RailwayRule().validate(mk(kink), catalog)).toMatchObject([
      { code: 'RAILWAY_CONNECTION', severity: 'warning', entityIds: [1, 2] },
    ]);

    // Continue either rail through the shared point and the same kink becomes an ordinary legal overlap.
    for (const [from, end] of [[kink[0]!, 1], [kink[1]!, 0]] as const) {
      const next = getRailExtensions(from, end, catalog).find((ext) => ext.connectionDirection === 'straight')!;
      const continued = mk([...kink, { id: 3, prototypeId: next.type, tx: next.tx, ty: next.ty, direction: next.direction }]);
      expect(codes(continued)).toEqual([]);
      expect(warningCodes(continued)).toEqual([]);
    }
  });

  it('verifies curve connectivity with RailConnectivityRule and requireConnected option', () => {
    for (const curve of geometryTruth.sanityCurves) {
      const rails: PlacedRail[] = curve.segments.map((seg, idx) => ({
        id: idx + 1,
        prototypeId: seg.name,
        tx: seg.tx + 20,
        ty: seg.ty + 20,
        direction: seg.direction as RailDirection,
      }));
      const bp: SpatialBlueprintIR = {
        id: curve.id, label: curve.id, width: 40, height: 40,
        entities: [], inputs: [], outputs: [], rails,
      };
      expect(codes(bp, { requireConnected: true })).toEqual([]);
      expect(createRailwayValidation(undefined, { requireConnected: true }).run(bp, catalog)).toEqual([]);
      expect(new RailConnectivityRule().validate(bp, catalog)).toEqual([]);

      // Shift the last segment by 2 tiles so it disconnects.
      const brokenRails = rails.map((r, idx) => (idx === rails.length - 1 ? { ...r, tx: r.tx + 2 } : r));
      const brokenBp = { ...bp, rails: brokenRails };
      expect(codes(brokenBp, { requireConnected: true })).toContain('RAILWAY_DISCONNECTED');
      expect(
        createRailwayValidation(undefined, { requireConnected: true }).run(brokenBp, catalog).map((i) => i.code),
      ).toContain('RAILWAY_DISCONNECTED');
      expect(new RailConnectivityRule().validate(brokenBp, catalog).map((i) => i.code)).toContain('RAILWAY_DISCONNECTED');
    }
  });

  it('validates rotated stations in all four orientations (E, S, W, N)', () => {
    for (const mode of ['load', 'unload'] as const) {
      const request = { station: 'Iron', mode, itemId: 'iron-plate', wagonCount: 2 } as const;
      const base = buildRailwayStation(catalog, request);
      const pipeline = createRailwayValidation(request);

      for (const [turns, expectedDir] of [[0, 'E'], [1, 'S'], [2, 'W'], [3, 'N']] as const) {
        const rotated = rotateBlueprintCW(base, turns);
        const stop = rotated.entities.find((e) => e.station === request.station)!;
        expect(stop.dir).toBe(expectedDir);
        expect(pipeline.run(rotated, catalog)).toEqual([]);
      }

      // Removing the entry signal from a southbound rotated station still fails RAILWAY_STATION.
      const south = rotateBlueprintCW(base, 1);
      const noSignal = { ...south, rails: south.rails!.filter((r) => r.prototypeId !== 'rail-signal') };
      expect(pipeline.run(noSignal, catalog).map((i) => i.code)).toContain('RAILWAY_STATION');

      // Misorienting the stop in a northbound rotated station triggers RAILWAY_STOP.
      const north = rotateBlueprintCW(base, 3);
      const badStop = {
        ...north,
        entities: north.entities.map((e) => (e.station ? { ...e, dir: 'E' as const } : e)),
      };
      expect(pipeline.run(badStop, catalog).map((i) => i.code)).toContain('RAILWAY_STOP');
    }
  });

  it('checks diagonal and curved rolling stock alignment cleanly', () => {
    const diag2: PlacedRail = { id: 1, prototypeId: 'straight-rail', tx: 2, ty: 2, direction: 2 };
    const diag6: PlacedRail = { id: 2, prototypeId: 'straight-rail', tx: 8, ty: 2, direction: 6 };
    const curveA: PlacedRail = { id: 3, prototypeId: 'curved-rail-a', tx: 14, ty: 4, direction: 0 };
    const base: SpatialBlueprintIR = {
      id: 'stock', label: 'stock', width: 24, height: 16,
      entities: [], inputs: [], outputs: [], rails: [diag2, diag6, curveA],
    };

    expect(codes({
      ...base,
      rollingStock: [
        { id: 10, prototypeId: 'locomotive', center: { x: 4, y: 4 }, orientation: 0.125 },
        { id: 11, prototypeId: 'cargo-wagon', center: { x: 10, y: 4 }, orientation: 0.375 },
        // Overhang tile (13, 3) on curved-rail-a:0 at (14, 4): the wagon sits slightly inside the bend.
        { id: 12, prototypeId: 'cargo-wagon', center: { x: 13.95, y: 3.2 }, orientation: 0.9375 },
      ],
    })).toEqual([]);

    // Rolling stock in free corner (2.5, 2.5) of diagonal straight-rail:2 -> RAILWAY_STOCK.
    expect(codes({
      ...base,
      rollingStock: [{ id: 10, prototypeId: 'locomotive', center: { x: 2.5, y: 2.5 }, orientation: 0.125 }],
    })).toContain('RAILWAY_STOCK');

    // Inside the overhang tile but 0.7 tiles away from the track -> RAILWAY_STOCK.
    expect(codes({
      ...base,
      rollingStock: [{ id: 10, prototypeId: 'cargo-wagon', center: { x: 13.5, y: 3.5 }, orientation: 0.9375 }],
    })).toContain('RAILWAY_STOCK');

    // Wrong orientation on diagonal straight-rail:6 -> RAILWAY_STOCK.
    expect(codes({
      ...base,
      rollingStock: [{ id: 10, prototypeId: 'locomotive', center: { x: 10, y: 4 }, orientation: 0.25 }],
    })).toContain('RAILWAY_STOCK');

    // Unused imports sanity check: ensure re-exported geometry helpers work through @fbs/engine.
    expect(findRailShapeSpec('curved-rail-a', 0)?.footprint).toEqual({ width: 2, height: 4 });
    expect(getRailBlockedTiles(curveA, catalog).length).toBe(11);
  });

  it('accepts rolling stock recorded on every rail shape in Factorio 2.1.25 and rejects it turned or shifted', () => {
    const coveredShapes = new Set<string>();
    const wrong: string[] = [];
    for (const track of stockTruth.tracks) {
      const rails = track.rails.map(([prototypeId, direction, tx, ty], index): PlacedRail => (
        { id: index + 1, prototypeId, direction, tx, ty }
      ));
      const bp: SpatialBlueprintIR = {
        id: track.id, label: track.id, entities: [], inputs: [], outputs: [],
        width: Math.max(...rails.map((r) => r.tx)) + 4, height: Math.max(...rails.map((r) => r.ty)) + 4,
      };
      for (const [prototypeId, x, y, orientation, railIndexes] of track.samples) {
        const angle = orientation * 2 * Math.PI;
        const stockCodes = (onRails: PlacedRail[], center: { x: number; y: number }, turned: number) => codes({
          ...bp, rails: onRails, rollingStock: [{ id: 1000, prototypeId, center, orientation: turned % 1 }],
        }).join();
        const name = `${track.id} ${prototypeId} ${x},${y}`;
        // On the whole track and on each single rail the game finds under the carriage centre.
        for (const onRails of [rails, ...railIndexes.map((index) => [rails[index]!])]) {
          if (onRails.length === 1) coveredShapes.add(`${onRails[0]!.prototypeId}:${onRails[0]!.direction}`);
          if (stockCodes(onRails, { x, y }, orientation) !== '') wrong.push(`${name}: rejected`);
          if (stockCodes(onRails, { x, y }, orientation + 0.5) !== '') wrong.push(`${name}: rejected in reverse`);
          if (stockCodes(onRails, { x, y }, orientation + 0.25) !== 'RAILWAY_STOCK') wrong.push(`${name}: accepted turned`);
          for (const shift of [-1, 1]) {
            const center = { x: x + shift * Math.cos(angle), y: y + shift * Math.sin(angle) };
            if (stockCodes(onRails, center, orientation) !== 'RAILWAY_STOCK') wrong.push(`${name}: accepted shifted by ${shift}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(coveredShapes.size).toBe(24);
  });
});
