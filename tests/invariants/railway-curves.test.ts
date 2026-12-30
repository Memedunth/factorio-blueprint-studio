import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { IGameDataCatalog, PlacedRail, RailDirection, RailwayPrototype } from '@fbs/ir';
import { BlueprintCodec, buildRailwayStation, createRailwayValidation, renderGridToAscii } from '@fbs/engine';
import type { FixtureTruth } from '../../tools/fixture-gen/src/fixtures.js';
import { buildRailGraph } from '../../packages/engine/src/railway/geometry.js';
import {
  buildRailSBend,
  buildRailSegmentChain,
  buildRailTurn45,
  buildRailTurn90,
  buildStraightTrack,
  composeRailBlueprints,
  resolveRailPalette,
} from '../../packages/engine/src/railway/curves.js';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const validation = createRailwayValidation();

const ALL_RAIL_DIRECTIONS: readonly RailDirection[] = [0, 2, 4, 6, 8, 10, 12, 14];
const CARDINAL_DIRECTIONS: readonly RailDirection[] = [0, 4, 8, 12];
const DIAGONAL_DIRECTIONS: readonly RailDirection[] = [2, 6, 10, 14];

const DIR16_VEC: Readonly<Record<number, readonly [number, number]>> = {
  0: [0, -1],
  4: [1, 0],
  8: [0, 1],
  12: [-1, 0],
};

function assertValidCurveBlueprint(bp: ReturnType<typeof buildStraightTrack>, expectedRailCount?: number) {
  const rails = bp.rails ?? [];
  if (expectedRailCount !== undefined) {
    expect(rails).toHaveLength(expectedRailCount);
  }
  expect(rails.length).toBeGreaterThan(0);
  expect(bp.width).toBeGreaterThan(0);
  expect(bp.height).toBeGreaterThan(0);
  expect(bp.width % 2).toBe(0);
  expect(bp.height % 2).toBe(0);
  expect(bp.snapToGrid).toEqual({ width: bp.width, height: bp.height, absolute: true });

  expect(rails.map((r) => r.id)).toEqual(rails.map((_, i) => i + 1));
  for (const r of rails) {
    expect(r.tx).toBeGreaterThanOrEqual(0);
    expect(r.ty).toBeGreaterThanOrEqual(0);
    expect(r.tx % 2).toBe(0);
    expect(r.ty % 2).toBe(0);
  }

  const graph = buildRailGraph(rails, catalog);
  expect(graph.components).toHaveLength(1);
  expect(graph.conflictingOverlaps).toEqual([]);
  expect(graph.unattachedSignals).toEqual([]);
  expect(graph.openEnds).toHaveLength(2);
  expect(validation.run(bp, catalog).filter((i) => i.severity === 'error')).toEqual([]);

  return graph;
}

function getChainEntryAndExit(rails: readonly PlacedRail[]) {
  const graph = buildRailGraph(rails, catalog);
  const firstId = rails[0]!.id;
  const lastId = rails[rails.length - 1]!.id;
  const entry = graph.openEnds.find((e) => e.railId === firstId);
  const exit = graph.openEnds.find((e) => e.railId === lastId);
  expect(entry, 'entry open end').toBeDefined();
  expect(exit, 'exit open end').toBeDefined();
  return { entry: entry!, exit: exit! };
}

describe('railway curve & track builders', () => {
  it('resolves all rail prototypes from catalog without hardcoded IDs', () => {
    const vanillaPalette = resolveRailPalette(catalog);
    expect(vanillaPalette['straight-rail'].id).toBe('straight-rail');
    expect(vanillaPalette['half-diagonal-rail'].id).toBe('half-diagonal-rail');
    expect(vanillaPalette['curved-rail-a'].id).toBe('curved-rail-a');
    expect(vanillaPalette['curved-rail-b'].id).toBe('curved-rail-b');

    const moddedProtos: RailwayPrototype[] = [
      { id: 'custom-straight', kind: 'rail', type: 'straight-rail', footprints: catalog.getRailway('straight-rail')!.footprints },
      { id: 'custom-half', kind: 'rail', type: 'half-diagonal-rail', footprints: catalog.getRailway('half-diagonal-rail')!.footprints },
      { id: 'custom-a', kind: 'rail', type: 'curved-rail-a', footprints: catalog.getRailway('curved-rail-a')!.footprints },
      { id: 'custom-b', kind: 'rail', type: 'curved-rail-b', footprints: catalog.getRailway('curved-rail-b')!.footprints },
    ];
    const customCatalog: IGameDataCatalog = {
      ...catalog,
      getRailway: (id) => moddedProtos.find((p) => p.id === id),
      listRailways: () => moddedProtos,
    };

    const turn = buildRailTurn90(customCatalog, { fromDirection: 4, turn: 'left' });
    expect(turn.rails!.every((r) => r.prototypeId.startsWith('custom-'))).toBe(true);
    const graph = buildRailGraph(turn.rails!, customCatalog);
    expect(graph.components).toHaveLength(1);
    expect(graph.conflictingOverlaps).toEqual([]);
  });

  it('builds straight, 45° diagonal, and 22.5° half-diagonal tracks accurately', () => {
    for (const dir of CARDINAL_DIRECTIONS) {
      const bp = buildStraightTrack(catalog, { direction: dir, length: 4 });
      const graph = assertValidCurveBlueprint(bp, 4);
      expect(graph.edges).toHaveLength(3);
      const { entry, exit } = getChainEntryAndExit(bp.rails!);
      expect(entry.end.dir16).toBe((dir + 8) % 16);
      expect(exit.end.dir16).toBe(dir);
      const [vx, vy] = DIR16_VEC[dir]!;
      expect((exit.end.x2 - entry.end.x2) / 2).toBe(vx * 8);
      expect((exit.end.y2 - entry.end.y2) / 2).toBe(vy * 8);
    }

    for (const dir of DIAGONAL_DIRECTIONS) {
      const bp = buildStraightTrack(catalog, { direction: dir, length: 3 });
      const graph = assertValidCurveBlueprint(bp, 3);
      expect(graph.edges).toHaveLength(2);
      // 45° diagonal steps (±2, ±2) with 4x4 overlapping free corners -> 8x8 bounding box for 3 segments.
      expect(bp.width).toBe(8);
      expect(bp.height).toBe(8);
      const { entry, exit } = getChainEntryAndExit(bp.rails!);
      expect(entry.end.dir16).toBe((dir + 8) % 16);
      expect(exit.end.dir16).toBe(dir);
    }

    for (const dir of [0, 2, 4, 6] as const) {
      const bp = buildStraightTrack(catalog, { direction: dir, type: 'half-diagonal-rail', length: 3 });
      const graph = assertValidCurveBlueprint(bp, 3);
      expect(graph.edges).toHaveLength(2);
      expect(bp.rails!.every((r) => r.prototypeId === 'half-diagonal-rail')).toBe(true);
      // Half-diagonal steps (±2, ±4) or (±4, ±2) per geometry.ts extensions.
      const r0 = bp.rails![0]!;
      const r1 = bp.rails![1]!;
      const dx = Math.abs(r1.tx - r0.tx);
      const dy = Math.abs(r1.ty - r0.ty);
      expect(new Set([dx, dy])).toEqual(new Set([2, 4]));
    }

    for (const oddDir of [1, 3, 5, 7, 9, 11, 13, 15] as const) {
      const bp = buildStraightTrack(catalog, { direction: oddDir, length: 2 });
      assertValidCurveBlueprint(bp, 2);
      const { entry, exit } = getChainEntryAndExit(bp.rails!);
      expect(entry.end.dir16).toBe((oddDir + 8) % 16);
      expect(exit.end.dir16).toBe(oddDir);
    }

    expect(() => buildStraightTrack(catalog, { direction: 0, length: 0 })).toThrow();
    expect(() => buildStraightTrack(catalog, { direction: 0, length: 1.5 })).toThrow();
    expect(() => buildStraightTrack(catalog, { direction: 8, type: 'half-diagonal-rail', length: 2 })).toThrow();
  });

  it('builds 45° turns across all 8 starting directions x left/right', () => {
    for (const fromDirection of ALL_RAIL_DIRECTIONS) {
      for (const turn of ['left', 'right'] as const) {
        const bp = buildRailTurn45(catalog, { fromDirection, turn });
        const graph = assertValidCurveBlueprint(bp, 4);
        expect(graph.edges).toHaveLength(3);

        const rails = bp.rails!;
        expect(rails[0]!.prototypeId).toBe('straight-rail');
        expect(rails[3]!.prototypeId).toBe('straight-rail');
        expect(new Set([rails[1]!.prototypeId, rails[2]!.prototypeId])).toEqual(
          new Set(['curved-rail-a', 'curved-rail-b']),
        );

        const { entry, exit } = getChainEntryAndExit(rails);
        const expectedExitDir16 = (fromDirection + (turn === 'right' ? 2 : 14)) % 16;
        expect(entry.end.dir16).toBe((fromDirection + 8) % 16);
        expect(exit.end.dir16).toBe(expectedExitDir16);

        // Optional leadIn / leadOut variants
        const bare = buildRailTurn45(catalog, { fromDirection, turn, leadIn: 0, leadOut: 0 });
        assertValidCurveBlueprint(bare, 2);
        const extended = buildRailTurn45(catalog, { fromDirection, turn, leadIn: 2, leadOut: 3 });
        assertValidCurveBlueprint(extended, 7);
      }
    }
  });

  it('builds 90° turns across all 8 starting directions x left/right and matches stage10 sanity curve', () => {
    const fixtureTruth = JSON.parse(
      readFileSync(new URL('../fixtures/rail-geometry.json', import.meta.url), 'utf8'),
    ) as FixtureTruth;
    const fixtureTurn90 = fixtureTruth.railGeometry!.sanityCurves.find((c) => c.id === 'turn-90')!;

    for (const fromDirection of ALL_RAIL_DIRECTIONS) {
      for (const turn of ['left', 'right'] as const) {
        const bp = buildRailTurn90(catalog, { fromDirection, turn });
        const graph = assertValidCurveBlueprint(bp, 6);
        expect(graph.edges).toHaveLength(5);

        const rails = bp.rails!;
        expect(rails[0]!.prototypeId).toBe('straight-rail');
        expect(rails[5]!.prototypeId).toBe('straight-rail');
        if (fromDirection % 4 === 0) {
          expect(rails.slice(1, 5).map((r) => r.prototypeId)).toEqual([
            'curved-rail-a',
            'curved-rail-b',
            'curved-rail-b',
            'curved-rail-a',
          ]);
        } else {
          expect(rails.slice(1, 5).map((r) => r.prototypeId)).toEqual([
            'curved-rail-b',
            'curved-rail-a',
            'curved-rail-a',
            'curved-rail-b',
          ]);
        }

        const { entry, exit } = getChainEntryAndExit(rails);
        const expectedExitDir16 = (fromDirection + (turn === 'right' ? 4 : 12)) % 16;
        expect(entry.end.dir16).toBe((fromDirection + 8) % 16);
        expect(exit.end.dir16).toBe(expectedExitDir16);

        const extended = buildRailTurn90(catalog, { fromDirection, turn, leadIn: 0, leadOut: 2 });
        assertValidCurveBlueprint(extended, 6);
      }
    }

    // Verify 90° left from North (0) matches the normalized geometry of fixture turn-90.
    const generated = buildRailTurn90(catalog, { fromDirection: 0, turn: 'left' });
    const minTx = Math.min(...fixtureTurn90.segments.map((s) => s.tx));
    const minTy = Math.min(...fixtureTurn90.segments.map((s) => s.ty));
    expect(generated.rails!.map((r) => ({ name: r.prototypeId, direction: r.direction, tx: r.tx, ty: r.ty }))).toEqual(
      fixtureTurn90.segments.map((s) => ({
        name: s.name,
        direction: s.direction,
        tx: s.tx - minTx,
        ty: s.ty - minTy,
      })),
    );
  });

  it('builds S-bends for shifts 2, 4, 6, 8 across cardinal and diagonal directions', () => {
    for (const fromDirection of CARDINAL_DIRECTIONS) {
      const [fx, fy] = DIR16_VEC[fromDirection]!;
      // Right-hand perpendicular vector in screen coords (x right, y down): (-fy, fx)
      const rx = -fy;
      const ry = fx;

      for (const side of ['left', 'right'] as const) {
        const sign = side === 'right' ? 1 : -1;
        for (const shiftTiles of [2, 4, 6, 8]) {
          const bp = buildRailSBend(catalog, { fromDirection, shiftTiles, side });
          const halfDiags = (shiftTiles - 2) / 2;
          const graph = assertValidCurveBlueprint(bp, 4 + halfDiags);
          expect(graph.edges).toHaveLength(3 + halfDiags);

          const rails = bp.rails!;
          expect(rails[0]!.prototypeId).toBe('straight-rail');
          expect(rails[1]!.prototypeId).toBe('curved-rail-a');
          for (let i = 0; i < halfDiags; i++) {
            expect(rails[2 + i]!.prototypeId).toBe('half-diagonal-rail');
          }
          expect(rails[2 + halfDiags]!.prototypeId).toBe('curved-rail-a');
          expect(rails[3 + halfDiags]!.prototypeId).toBe('straight-rail');

          const { entry, exit } = getChainEntryAndExit(rails);
          expect(entry.end.dir16).toBe((fromDirection + 8) % 16);
          expect(exit.end.dir16).toBe(fromDirection);

          const dx = (exit.end.x2 - entry.end.x2) / 2;
          const dy = (exit.end.y2 - entry.end.y2) / 2;
          const lateral = dx * rx + dy * ry;
          const longitudinal = dx * fx + dy * fy;
          expect(lateral).toBe(sign * shiftTiles);
          // 2 straight rails (4t) + 2 curved-rail-a (10t) + k * half-diagonal (4t each)
          expect(longitudinal).toBe(14 + 4 * halfDiags);
        }
      }
    }

    for (const fromDirection of DIAGONAL_DIRECTIONS) {
      for (const side of ['left', 'right'] as const) {
        for (const shiftTiles of [2, 4, 6]) {
          const bp = buildRailSBend(catalog, { fromDirection, shiftTiles, side });
          const halfDiags = (shiftTiles - 2) / 2;
          assertValidCurveBlueprint(bp, 4 + halfDiags);
          const { entry, exit } = getChainEntryAndExit(bp.rails!);
          expect(entry.end.dir16).toBe((fromDirection + 8) % 16);
          expect(exit.end.dir16).toBe(fromDirection);

          const dx = (exit.end.x2 - entry.end.x2) / 2;
          const dy = (exit.end.y2 - entry.end.y2) / 2;
          const laneShift = fromDirection === 2 || fromDirection === 10 ? Math.abs(dx + dy) : Math.abs(dx - dy);
          expect(laneShift).toBe(shiftTiles);
        }
      }
    }

    for (const badShift of [-2, 0, 1, 3, 5, 2.5, Number.NaN]) {
      expect(() => buildRailSBend(catalog, { fromDirection: 0, shiftTiles: badShift, side: 'right' })).toThrow();
    }
  });

  it('normalizes arbitrary segment chains and rejects invalid/self-overlapping steps', () => {
    const chain = buildRailSegmentChain(
      catalog,
      { type: 'straight-rail', direction: 0, tx: -10, ty: 14, endIndex: 0 },
      ['right', 'straight', 'left', 'straight'],
      { id: 'custom-chain', label: 'Custom Chain' },
    );
    assertValidCurveBlueprint(chain, 5);
    expect(Math.min(...chain.rails!.map((r) => r.tx))).toBe(0);
    expect(Math.min(...chain.rails!.map((r) => r.ty))).toBe(0);

    // Odd start coordinate rejected.
    expect(() =>
      buildRailSegmentChain(catalog, { type: 'straight-rail', direction: 0, tx: 1, ty: 0 }, []),
    ).toThrow();

    // 15 right turns from curved-rail-a:2 closes a 16-segment circle cleanly; a 16th step overlaps segment 1.
    const circle = buildRailSegmentChain(
      catalog,
      { type: 'curved-rail-a', direction: 2, tx: 0, ty: 0, endIndex: 1 },
      Array.from({ length: 15 }, () => 'right' as const),
    );
    const circleGraph = buildRailGraph(circle.rails!, catalog);
    expect(circleGraph.components).toHaveLength(1);
    expect(circleGraph.openEnds).toEqual([]);
    expect(circleGraph.conflictingOverlaps).toEqual([]);

    expect(() =>
      buildRailSegmentChain(
        catalog,
        { type: 'curved-rail-a', direction: 2, tx: 0, ty: 0, endIndex: 1 },
        Array.from({ length: 16 }, () => 'right' as const),
      ),
    ).toThrow();

    // Impossible extension target rejected.
    expect(() =>
      buildRailSegmentChain(
        catalog,
        { type: 'straight-rail', direction: 0, endIndex: 0 },
        [{ type: 'straight-rail', direction: 4 }],
      ),
    ).toThrow();
  });

  it('composes rail and station blueprints deterministically without duplicating exact overlapping rails', () => {
    const westEast = buildStraightTrack(catalog, { direction: 4, length: 4 });
    const turn = buildRailTurn90(catalog, { fromDirection: 4, turn: 'right', leadIn: 1, leadOut: 1 });

    // Place turn overlapping the last segment of westEast at dx = 6, dy = 0.
    const merged = composeRailBlueprints(
      [
        { blueprint: westEast, dx: 0, dy: 0 },
        { blueprint: turn, dx: 6, dy: 0 },
      ],
      catalog,
      { id: 'merged-junction', label: 'Merged Junction' },
    );

    // 4 straight rails + 6 turn rails - 1 deduplicated overlapping straight rail at (6, 0) = 9 rails.
    assertValidCurveBlueprint(merged, 9);

    // Compose an eastbound station with a 90° south exit turn and a crossing vertical track.
    const station = buildRailwayStation(catalog, { station: 'Iron', mode: 'load', itemId: 'iron-plate' });
    const crossing = buildStraightTrack(catalog, { direction: 0, length: 4 });
    const stationWithTurn = composeRailBlueprints(
      [
        { blueprint: station, dx: 0, dy: 0 },
        { blueprint: turn, dx: station.width - 2, dy: 4 },
        { blueprint: crossing, dx: -4, dy: 2 },
      ],
      catalog,
    );

    const issues = validation.run(stationWithTurn, catalog).filter((i) => i.severity === 'error');
    expect(issues).toEqual([]);
    const ids = [
      ...stationWithTurn.entities.map((e) => e.id),
      ...(stationWithTurn.rails ?? []).map((r) => r.id),
    ];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort((a, b) => a - b)).toEqual(ids.map((_, i) => i + 1));

    // Odd offset rejected to protect the 2-tile rail grid.
    expect(() =>
      composeRailBlueprints([{ blueprint: westEast, dx: 1, dy: 0 }], catalog),
    ).toThrow();
  });

  it('passes ASCII visualization, BlueprintCodec round-trip, and byte-for-byte determinism', () => {
    const turn = buildRailTurn90(catalog, { fromDirection: 4, turn: 'right' });
    const sbend = buildRailSBend(catalog, { fromDirection: 0, shiftTiles: 4, side: 'right' });
    const diag = buildStraightTrack(catalog, { direction: 2, length: 3 });

    for (const [bp, rebuild] of [
      [turn, () => buildRailTurn90(catalog, { fromDirection: 4, turn: 'right' })],
      [sbend, () => buildRailSBend(catalog, { fromDirection: 0, shiftTiles: 4, side: 'right' })],
      [diag, () => buildStraightTrack(catalog, { direction: 2, length: 3 })],
    ] as const) {
      const ascii = renderGridToAscii(bp, catalog);
      expect(ascii.split('\n')).toHaveLength(bp.height);
      expect(ascii.split('\n').every((row) => row.length === bp.width)).toBe(true);
      expect(ascii).toMatch(/[~=/\\|]/);

      const encoded1 = codec.encode(bp, catalog);
      const encoded2 = codec.encode(rebuild(), catalog);
      expect(encoded1).toBe(encoded2);

      const decoded = codec.fromDto(codec.decode(encoded1), catalog, bp.id);
      expect(decoded.rails).toEqual(bp.rails);
      expect(decoded.width).toBe(bp.width);
      expect(decoded.height).toBe(bp.height);
      expect(decoded.snapToGrid).toEqual(bp.snapToGrid);
      expect(renderGridToAscii(decoded, catalog)).toBe(ascii);
      expect(codec.encode(decoded, catalog)).toBe(encoded1);
    }

    // Sanity check exact ASCII layout for a 2x4 vertical straight track.
    const vertical = buildStraightTrack(catalog, { direction: 0, length: 2 });
    expect(renderGridToAscii(vertical, catalog)).toBe(['||', '||', '||', '||'].join('\n'));
  });
});
