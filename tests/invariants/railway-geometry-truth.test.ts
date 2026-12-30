import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { IGameDataCatalog, PlacedRail, RailDirection, RailwayPrototype, SignalDirection } from '@fbs/ir';
import type { FixtureTruth, RailEndGeometry, RailGeometryProbe } from '../../tools/fixture-gen/src/fixtures.js';
import {
  RAIL_SHAPE_SPECS,
  areRailsConnected,
  buildRailGraph,
  canRailsOverlap,
  findRailShapeSpec,
  getRailBlockedTiles,
  getRailEnds,
  getRailExtensions,
  getRailPrototypeType,
  getRailShapeSpec,
  getRailSignalBlockedTiles,
  isSignalAttachedToRail,
  transformRailSpec,
} from '../../packages/engine/src/railway/geometry.js';
import type { RailEndSpec, RailType } from '../../packages/engine/src/railway/geometry.js';

const catalog = new VanillaCatalog();
const fixtureTruth = JSON.parse(
  readFileSync(new URL('../fixtures/rail-geometry.json', import.meta.url), 'utf8'),
) as FixtureTruth;
const geometryTruth: RailGeometryProbe = fixtureTruth.railGeometry!;
const signalsTruth = JSON.parse(
  readFileSync(new URL('../fixtures/signals.json', import.meta.url), 'utf8'),
) as FixtureTruth;

const toSlotFromFixture = (loc: { position: { x: number; y: number }; direction: number }) => ({
  dtx: loc.position.x - 0.5,
  dty: loc.position.y - 0.5,
  direction: loc.direction as SignalDirection,
});

const toLocFromFixture = (loc: { position: { x: number; y: number }; direction: number }) => ({
  dx2: loc.position.x * 2,
  dy2: loc.position.y * 2,
  dir16: loc.direction as SignalDirection,
});

function expectEndMatches(actual: RailEndSpec, expected: RailEndGeometry, endName: 'front' | 'back') {
  expect(actual.end).toBe(endName);
  const loc = toLocFromFixture(expected.location);
  expect(actual.location).toEqual(loc);
  expect({ dx2: actual.dx2, dy2: actual.dy2, dir16: actual.dir16 }).toEqual(loc);
  expect(actual.inSignal).toEqual(toSlotFromFixture(expected.inSignalLocation));
  expect(actual.outSignal).toEqual(toSlotFromFixture(expected.outSignalLocation));

  if (expected.alternativeInSignalLocation) {
    expect(actual.altInSignal).toEqual(toSlotFromFixture(expected.alternativeInSignalLocation));
  } else {
    expect(actual.altInSignal).toBeUndefined();
  }
  if (expected.alternativeOutSignalLocation) {
    expect(actual.altOutSignal).toEqual(toSlotFromFixture(expected.alternativeOutSignalLocation));
  } else {
    expect(actual.altOutSignal).toBeUndefined();
  }

  expect(actual.extensions).toEqual(
    expected.extensions.map((ext) => ({
      type: ext.name,
      direction: ext.direction,
      dtx: ext.dtx,
      dty: ext.dty,
      connectionDirection: ext.connectionDirection,
      targetRailEnd: ext.targetRailEnd,
      goal: toLocFromFixture(ext.goal),
    })),
  );
}

describe('railway geometry truth against Factorio 2.1.25 fixture', () => {
  it('covers all 24 canonical shapes with exact footprint, ends, signals, extensions, masks, and transforms', () => {
    expect(geometryTruth.shapes).toHaveLength(24);
    expect(RAIL_SHAPE_SPECS).toHaveLength(24);

    for (const shape of geometryTruth.shapes) {
      const type = shape.name as RailType;
      const direction = shape.direction as RailDirection;
      const spec = getRailShapeSpec(type, direction);

      expect(spec.footprint).toEqual({ width: shape.tileWidth, height: shape.tileHeight });
      expect(catalog.getRailway(shape.name)?.footprints?.[direction]).toEqual(spec.footprint);

      expectEndMatches(spec.ends[0], shape.ends.front, 'front');
      expectEndMatches(spec.ends[1], shape.ends.back, 'back');

      expect(spec.blockedBuildingTiles).toEqual(shape.blockedBuildingTiles.map((t) => [t.dx, t.dy]));
      expect(spec.blockedSignalTiles).toEqual(shape.signalProbe.blockedSignalTiles.map((t) => [t.dx, t.dy]));

      const rot = shape.transforms.rotated90CW;
      const mirX = shape.transforms.mirroredX;
      const mirY = shape.transforms.mirroredY;
      expect(transformRailSpec(type, direction, 'rot90cw')).toEqual({
        type: rot.name, direction: rot.direction, dtx: rot.dtx, dty: rot.dty,
      });
      expect(transformRailSpec(type, direction, 'mirrorX')).toEqual({
        type: mirX.name, direction: mirX.direction, dtx: mirX.dtx, dty: mirX.dty,
      });
      expect(transformRailSpec(type, direction, 'mirrorY')).toEqual({
        type: mirY.name, direction: mirY.direction, dtx: mirY.dtx, dty: mirY.dty,
      });
    }

    expect(findRailShapeSpec('straight-rail', 8)).toBeUndefined();
    expect(() => getRailShapeSpec('straight-rail', 8)).toThrow();
  });

  it('matches every conflictingOverlap scan and all 45 overlapProbes in Factorio 2.1.25', () => {
    const offsets = [-6, -4, -2, 0, 2, 4, 6];
    for (const shape of geometryTruth.shapes) {
      const base: PlacedRail = {
        id: 1,
        prototypeId: shape.name,
        tx: 0,
        ty: 0,
        direction: shape.direction as RailDirection,
      };
      const expectedConflicts = new Set(
        shape.conflictingOverlaps.map((c) => `${c.name}:${c.direction}:${c.dtx}:${c.dty}`),
      );
      expect(expectedConflicts.size).toBe(1);
      expect(expectedConflicts.has(`${shape.name}:${shape.direction}:0:0`)).toBe(true);

      for (const otherShape of geometryTruth.shapes) {
        for (const dtx of offsets) {
          for (const dty of offsets) {
            const other: PlacedRail = {
              id: 2,
              prototypeId: otherShape.name,
              tx: dtx,
              ty: dty,
              direction: otherShape.direction as RailDirection,
            };
            const key = `${otherShape.name}:${otherShape.direction}:${dtx}:${dty}`;
            expect(canRailsOverlap(base, other, catalog), `${shape.name}:${shape.direction} vs ${key}`)
              .toBe(!expectedConflicts.has(key));
          }
        }
      }
    }

    expect(geometryTruth.overlapProbes).toHaveLength(45);
    for (const probe of geometryTruth.overlapProbes) {
      const a: PlacedRail = {
        id: 1,
        prototypeId: probe.base.name,
        tx: probe.base.tx,
        ty: probe.base.ty,
        direction: probe.base.direction as RailDirection,
      };
      const b: PlacedRail = {
        id: 2,
        prototypeId: probe.other.name,
        tx: probe.other.tx,
        ty: probe.other.ty,
        direction: probe.other.direction as RailDirection,
      };
      expect(probe.canPlace, probe.id).toBe(probe.canBuildBlueprint);
      expect(canRailsOverlap(a, b, catalog), probe.id).toBe(probe.canPlace);
    }
  });

  it('connects all sanityCurves into a single component with 0 conflicts and 0 unattached signals', () => {
    expect(geometryTruth.sanityCurves.length).toBeGreaterThanOrEqual(3);

    for (const curve of geometryTruth.sanityCurves) {
      expect(curve.allCreated).toBe(true);
      expect(curve.forwardConnected).toBe(true);
      expect(curve.backwardConnected).toBe(true);

      const rails: PlacedRail[] = curve.segments.map((seg, index) => ({
        id: index + 1,
        prototypeId: seg.name,
        tx: seg.tx,
        ty: seg.ty,
        direction: seg.direction as RailDirection,
      }));

      for (let i = 0; i < rails.length - 1; i++) {
        const curr = rails[i]!;
        const next = rails[i + 1]!;
        expect(areRailsConnected(curr, next, catalog), `${curve.id} step ${i}`).toBe(true);
        expect(areRailsConnected(next, curr, catalog), `${curve.id} rev step ${i}`).toBe(true);

        const allExts = [...getRailExtensions(curr, 0, catalog), ...getRailExtensions(curr, 1, catalog)];
        expect(allExts.some((ext) =>
          ext.type === next.prototypeId && ext.direction === next.direction
          && ext.tx === next.tx && ext.ty === next.ty)).toBe(true);
      }

      if (rails.length >= 3) {
        expect(areRailsConnected(rails[0]!, rails[rails.length - 1]!, catalog)).toBe(false);
      }

      const graph = buildRailGraph(rails, catalog);
      expect(graph.nodes).toHaveLength(rails.length);
      expect(graph.edges).toHaveLength(rails.length - 1);
      expect(graph.components).toHaveLength(1);
      expect(graph.components[0]!.nodeIds).toEqual(rails.map((r) => r.id));
      expect(graph.openEnds).toHaveLength(2);
      expect(graph.signalAttachments).toEqual([]);
      expect(graph.unattachedSignals).toEqual([]);
      expect(graph.conflictingOverlaps).toEqual([]);
    }
  });

  it('attaches all 80 signals from signals.json to their 24 rails with 0 unattached signals', () => {
    const rails: PlacedRail[] = [];
    for (const entity of signalsTruth.entities) {
      const proto = catalog.getRailway(entity.name);
      if (!proto || (proto.kind !== 'rail' && proto.kind !== 'signal')) continue;
      const dir = entity.direction as SignalDirection;
      const size = proto.footprints?.[dir];
      expect(size, `${entity.name} dir ${dir}`).toBeDefined();
      rails.push({
        id: entity.entityNumber,
        prototypeId: entity.name,
        tx: entity.position.x - size!.width / 2,
        ty: entity.position.y - size!.height / 2,
        direction: dir,
      });
    }

    const graph = buildRailGraph(rails, catalog);
    expect(graph.nodes).toHaveLength(24);
    expect(graph.signalAttachments).toHaveLength(80);
    expect(graph.unattachedSignals).toEqual([]);
    expect(graph.conflictingOverlaps).toEqual([]);

    for (const attachment of graph.signalAttachments) {
      const targetRail = graph.nodes.find((n) => n.rail.id === attachment.railIds[0])!.rail;
      expect(isSignalAttachedToRail(attachment.signal, targetRail, catalog)).toBe(true);
    }
  });

  it('transforms world coordinates deterministically and classifies prototypes via catalog.getRailway', () => {
    const customProtos = new Map<string, RailwayPrototype>([
      ['modded-straight', { id: 'modded-straight', kind: 'rail', type: 'straight-rail', footprints: catalog.getRailway('straight-rail')!.footprints }],
      ['modded-curve', { id: 'modded-curve', kind: 'rail', type: 'curved-rail-a', footprints: catalog.getRailway('curved-rail-a')!.footprints }],
      ['modded-signal', { id: 'modded-signal', kind: 'signal', type: 'rail-signal', footprints: catalog.getRailway('rail-signal')!.footprints }],
    ]);
    const customCatalog: IGameDataCatalog = {
      ...catalog,
      getRailway: (id) => customProtos.get(id),
      listRailways: () => [...customProtos.values()],
    };

    const r1: PlacedRail = { id: 10, prototypeId: 'modded-straight', tx: 10, ty: -6, direction: 0 };
    const r2: PlacedRail = { id: 20, prototypeId: 'modded-curve', tx: 10, ty: -10, direction: 0 };
    const rDup: PlacedRail = { id: 30, prototypeId: 'modded-straight', tx: 10, ty: -6, direction: 0 };
    const sig: PlacedRail = { id: 40, prototypeId: 'modded-signal', tx: 9, ty: -6, direction: 0 };
    const badSig: PlacedRail = { id: 50, prototypeId: 'modded-signal', tx: 9, ty: -6, direction: 4 };

    expect(getRailPrototypeType('modded-straight', customCatalog)).toBe('straight-rail');
    expect(getRailPrototypeType('modded-signal', customCatalog)).toBeUndefined();
    expect(getRailPrototypeType('straight-rail', customCatalog)).toBeUndefined();

    const [front, back] = getRailEnds(r1, customCatalog);
    expect(front).toMatchObject({ end: 'front', x2: 22, y2: -12, dir16: 0, inSignal: { tx: 9, ty: -6, direction: 0 } });
    expect(back).toMatchObject({ end: 'back', x2: 22, y2: -8, dir16: 8 });

    expect(getRailBlockedTiles(r1, customCatalog)).toEqual([
      { tx: 10, ty: -6 }, { tx: 11, ty: -6 }, { tx: 10, ty: -5 }, { tx: 11, ty: -5 },
    ]);
    expect(getRailSignalBlockedTiles(r1, customCatalog)).toHaveLength(60);
    expect(areRailsConnected(r1, r2, customCatalog)).toBe(true);
    expect(canRailsOverlap(r1, rDup, customCatalog)).toBe(false);
    expect(canRailsOverlap(r1, r2, customCatalog)).toBe(true);
    expect(isSignalAttachedToRail(sig, r1, customCatalog)).toBe(true);
    expect(isSignalAttachedToRail(badSig, r1, customCatalog)).toBe(false);

    const ordered = buildRailGraph([r1, r2, rDup, sig, badSig], customCatalog);
    const reversed = buildRailGraph([badSig, sig, rDup, r2, r1], customCatalog);
    expect(reversed).toEqual(ordered);
    expect(ordered.conflictingOverlaps).toEqual([
      { aId: 10, bId: 30, type: 'straight-rail', direction: 0, tx: 10, ty: -6 },
    ]);
    expect(ordered.signalAttachments).toHaveLength(1);
    expect(ordered.unattachedSignals).toEqual([badSig]);
    expect(ordered.components).toEqual([{ nodeIds: [10, 20, 30] }]);
  });
});
