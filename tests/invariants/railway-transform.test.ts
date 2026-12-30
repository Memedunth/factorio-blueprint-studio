import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec,
  buildRailwayStation,
  createRailwayValidation,
  RailwayRule,
  renderGridToAscii,
} from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type {
  PlacedRail,
  RailDirection,
  SignalDirection,
  SpatialBlueprintIR,
} from '@fbs/ir';
import type { FixtureTruth } from '../../tools/fixture-gen/src/fixtures.js';
import { buildRailGraph } from '../../packages/engine/src/railway/geometry.js';
import {
  mirrorRailBlueprint,
  rotateRailBlueprint,
} from '../../packages/engine/src/railway/transform.js';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const signalsTruth = JSON.parse(
  readFileSync(new URL('../fixtures/signals.json', import.meta.url), 'utf8'),
) as FixtureTruth;
const geometryTruth = JSON.parse(
  readFileSync(new URL('../fixtures/rail-geometry.json', import.meta.url), 'utf8'),
).railGeometry!;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

function rotateSequential<T extends SpatialBlueprintIR>(bp: T, turns: number): T {
  let current = bp;
  for (let i = 0; i < turns; i++) {
    current = rotateRailBlueprint(current, catalog, 1);
  }
  return current;
}

function normalizeTrackFixture(
  rawRails: ReadonlyArray<{ id: number; prototypeId: string; tx: number; ty: number; direction: SignalDirection }>,
): SpatialBlueprintIR {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rawRails) {
    const size = catalog.getRailway(r.prototypeId)?.footprints?.[r.direction];
    if (!size) throw new Error(`Missing footprint for ${r.prototypeId}:${r.direction}`);
    minX = Math.min(minX, r.tx);
    minY = Math.min(minY, r.ty);
    maxX = Math.max(maxX, r.tx + size.width);
    maxY = Math.max(maxY, r.ty + size.height);
  }
  // Keep 2-tile grid parity by rounding origin down to an even integer and bounds up to even integers.
  const shiftX = -Math.floor(minX / 2) * 2;
  const shiftY = -Math.floor(minY / 2) * 2;
  const width = Math.ceil((maxX + shiftX) / 2) * 2;
  const height = Math.ceil((maxY + shiftY) / 2) * 2;
  return {
    id: 'normalized-rails',
    label: 'normalized-rails',
    width,
    height,
    entities: [],
    inputs: [],
    outputs: [],
    rails: rawRails.map((r) => ({
      ...r,
      tx: r.tx + shiftX,
      ty: r.ty + shiftY,
    })),
  };
}

describe('railway blueprint geometric transforms', () => {
  describe('station rotations across all 4 cardinal orientations', () => {
    it('renders exact expected ASCII for 1-1 load and unload stations in E, S, W, N', () => {
      const load = buildRailwayStation(catalog, {
        station: 'Iron Load',
        mode: 'load',
        itemId: 'iron-plate',
        wagonCount: 1,
      });
      expect(renderGridToAscii(rotateRailBlueprint(load, catalog, 0), catalog)).toEqual([
        '..vvvvvv........',
        '..↓↓↓↓↓↓........',
        '..CCCCCC........',
        '.P↓↓↓↓↓↓P.....P.',
        '================',
        '================',
        '.!............TT',
        '..............TT',
      ].join('\n'));
      expect(renderGridToAscii(rotateRailBlueprint(load, catalog, 1), catalog)).toEqual([
        '..||....',
        '.!||P...',
        '..||←C←<',
        '..||←C←<',
        '..||←C←<',
        '..||←C←<',
        '..||←C←<',
        '..||←C←<',
        '..||P...',
        '..||....',
        '..||....',
        '..||....',
        '..||....',
        '..||....',
        'TT||P...',
        'TT||....',
      ].join('\n'));
      expect(renderGridToAscii(rotateRailBlueprint(load, catalog, 2), catalog)).toEqual([
        'TT..............',
        'TT............!.',
        '================',
        '================',
        '.P.....P↑↑↑↑↑↑P.',
        '........CCCCCC..',
        '........↑↑↑↑↑↑..',
        '........^^^^^^..',
      ].join('\n'));
      expect(renderGridToAscii(rotateRailBlueprint(load, catalog, 3), catalog)).toEqual([
        '....||TT',
        '...P||TT',
        '....||..',
        '....||..',
        '....||..',
        '....||..',
        '....||..',
        '...P||..',
        '>→C→||..',
        '>→C→||..',
        '>→C→||..',
        '>→C→||..',
        '>→C→||..',
        '>→C→||..',
        '...P||!.',
        '....||..',
      ].join('\n'));

      const unload = buildRailwayStation(catalog, {
        station: 'Iron Unload',
        mode: 'unload',
        itemId: 'iron-plate',
        wagonCount: 1,
      });
      expect(renderGridToAscii(rotateRailBlueprint(unload, catalog, 1), catalog)).toEqual([
        '..||....',
        '.!||P...',
        '..||→C→>',
        '..||→C→>',
        '..||→C→>',
        '..||→C→>',
        '..||→C→>',
        '..||→C→>',
        '..||P...',
        '..||....',
        '..||....',
        '..||....',
        '..||....',
        '..||....',
        'TT||P...',
        'TT||....',
      ].join('\n'));
      expect(renderGridToAscii(rotateRailBlueprint(unload, catalog, 2), catalog)).toEqual([
        'TT..............',
        'TT............!.',
        '================',
        '================',
        '.P.....P↓↓↓↓↓↓P.',
        '........CCCCCC..',
        '........↓↓↓↓↓↓..',
        '........vvvvvv..',
      ].join('\n'));
      expect(renderGridToAscii(rotateRailBlueprint(unload, catalog, 3), catalog)).toEqual([
        '....||TT',
        '...P||TT',
        '....||..',
        '....||..',
        '....||..',
        '....||..',
        '....||..',
        '...P||..',
        '<←C←||..',
        '<←C←||..',
        '<←C←||..',
        '<←C←||..',
        '<←C←||..',
        '<←C←||..',
        '...P||!.',
        '....||..',
      ].join('\n'));
    });

    for (const wagonCount of [1, 2, 4] as const) {
      it.each(['load', 'unload'] as const)(
        `rotates 1-${wagonCount} %s station across 0/1/2/3 turns with 0 validation errors, codec round-trip, and 4x90° identity`,
        (mode) => {
          const base = buildRailwayStation(catalog, {
            station: `Ore-${mode}-${wagonCount}`,
            mode,
            itemId: 'iron-ore',
            wagonCount,
            beltTier: 'red',
          });
          const expectedDirs = ['E', 'S', 'W', 'N'] as const;
          const validation = createRailwayValidation();
          const railRule = new RailwayRule();
          const baseEncoded = codec.encode(base, catalog);

          for (const turns of [0, 1, 2, 3] as const) {
            const rotated = rotateRailBlueprint(base, catalog, turns);
            const stop = rotated.entities.find((e) => e.station)!;
            expect(stop.dir).toBe(expectedDirs[turns]);

            if (turns % 2 === 1) {
              expect(rotated.width).toBe(base.height);
              expect(rotated.height).toBe(base.width);
              expect(rotated.snapToGrid).toEqual({
                width: base.height,
                height: base.width,
                absolute: true,
              });
            } else {
              expect(rotated.width).toBe(base.width);
              expect(rotated.height).toBe(base.height);
              expect(rotated.snapToGrid).toEqual(base.snapToGrid);
            }

            // RailwayRule and general spatial pipeline report 0 errors.
            expect(railRule.validate(rotated, catalog)).toEqual([]);
            expect(validation.run(rotated, catalog).filter((i) => i.severity === 'error')).toEqual([]);

            // Visual track span check via ASCII.
            const lines = renderGridToAscii(rotated, catalog).split('\n');
            expect(lines).toHaveLength(rotated.height);
            for (const line of lines) expect(line).toHaveLength(rotated.width);
            if (turns === 0) expect(lines[4]).toBe('='.repeat(rotated.width));
            if (turns === 1) expect(lines.every((l) => l[2] === '|' && l[3] === '|')).toBe(true);
            if (turns === 2) expect(lines[2]).toBe('='.repeat(rotated.width));
            if (turns === 3) expect(lines.every((l) => l[4] === '|' && l[5] === '|')).toBe(true);

            // BlueprintCodec encode/decode round-trip.
            const encoded = codec.encode(rotated, catalog);
            const decoded = codec.fromDto(codec.decode(encoded), catalog, rotated.id);
            expect(decoded.entities).toEqual(rotated.entities);
            expect(decoded.rails).toEqual(rotated.rails);
            expect(decoded.snapToGrid).toEqual(rotated.snapToGrid);
            expect(railRule.validate(decoded, catalog)).toEqual([]);
            expect(codec.decode(codec.encode(decoded, catalog))).toEqual(codec.decode(encoded));

            // Compositional rotation matches direct turns.
            expect(rotateSequential(base, turns)).toEqual(rotated);
          }

          // 4 x 90° === original across every field and encoded string.
          const fullTurn = rotateSequential(base, 4);
          expect(fullTurn).toEqual(base);
          expect(codec.encode(fullTurn, catalog)).toBe(baseEncoded);
        },
      );
    }

    it('rotates a station with stopped locomotive + cargo wagons and preserves RailwayRule alignment in E, S, W, N', () => {
      const station = buildRailwayStation(catalog, {
        station: 'TrainStopTest',
        mode: 'unload',
        itemId: 'iron-plate',
        wagonCount: 2,
      });
      const stop = station.entities.find((e) => e.station)!;
      const pitch = catalog.getRailway('cargo-wagon')!.rollingStock!.lengthTiles;
      const nextId = Math.max(...station.entities.map((e) => e.id), ...(station.rails ?? []).map((r) => r.id)) + 1;
      const locoId = nextId;
      const wagon1Id = nextId + 1;
      const wagon2Id = nextId + 2;

      const withTrain: WiredBlueprint = {
        ...station,
        rollingStock: [
          { id: locoId, prototypeId: 'locomotive', center: { x: stop.tx - 2, y: 5 }, orientation: 0.25 },
          { id: wagon1Id, prototypeId: 'cargo-wagon', center: { x: stop.tx - 2 - pitch, y: 5 }, orientation: 0.25 },
          { id: wagon2Id, prototypeId: 'cargo-wagon', center: { x: stop.tx - 2 - 2 * pitch, y: 5 }, orientation: 0.25 },
        ],
        stockConnections: [
          { stockId: locoId, backId: wagon1Id },
          { stockId: wagon1Id, frontId: locoId, backId: wagon2Id },
          { stockId: wagon2Id, frontId: wagon1Id },
        ],
        trainSchedules: [
          {
            locomotiveIds: [locoId],
            records: [{ station: 'TrainStopTest', waitConditions: [{ type: 'empty' }] }],
          },
        ],
      };

      const expectedOrientations = [0.25, 0.5, 0.75, 0] as const;
      const railRule = new RailwayRule();
      const validation = createRailwayValidation();

      for (const turns of [0, 1, 2, 3] as const) {
        const rotated = rotateRailBlueprint(withTrain, catalog, turns);
        expect(rotated.rollingStock![0]!.orientation).toBe(expectedOrientations[turns]);
        expect(rotated.rollingStock![1]!.orientation).toBe(expectedOrientations[turns]);
        expect(rotated.rollingStock![2]!.orientation).toBe(expectedOrientations[turns]);
        expect(railRule.validate(rotated, catalog)).toEqual([]);
        expect(validation.run(rotated, catalog).filter((i) => i.severity === 'error')).toEqual([]);

        const roundTripped = codec.fromDto(codec.decode(codec.encode(rotated, catalog)), catalog, rotated.id);
        expect(roundTripped.rollingStock).toEqual(rotated.rollingStock);
        expect(roundTripped.stockConnections).toEqual(rotated.stockConnections);
        expect(roundTripped.trainSchedules).toEqual(rotated.trainSchedules);
        expect(railRule.validate(roundTripped, catalog)).toEqual([]);
      }

      expect(rotateSequential(withTrain, 4)).toEqual(withTrain);
    });
  });

  describe('rail curves, all 24 shapes, and attached signals under rotation and mirroring', () => {
    it('preserves 100% rail connectivity across all 4 rotations and X/Y mirrors on sanity curves', () => {
      for (const curve of geometryTruth.sanityCurves) {
        const rawRails: PlacedRail[] = curve.segments.map((seg: { name: string; tx: number; ty: number; direction: number }, idx: number) => ({
          id: idx + 1,
          prototypeId: seg.name,
          tx: seg.tx,
          ty: seg.ty,
          direction: seg.direction as RailDirection,
        }));
        const bp = normalizeTrackFixture(rawRails);
        const baseGraph = buildRailGraph(bp.rails!, catalog);
        expect(baseGraph.components).toHaveLength(1);
        expect(baseGraph.edges).toHaveLength(rawRails.length - 1);
        expect(baseGraph.conflictingOverlaps).toEqual([]);

        for (const turns of [0, 1, 2, 3] as const) {
          const rotated = rotateRailBlueprint(bp, catalog, turns);
          const g = buildRailGraph(rotated.rails!, catalog);
          expect(g.nodes, `${curve.id} rot=${turns}`).toHaveLength(baseGraph.nodes.length);
          expect(g.edges, `${curve.id} rot=${turns}`).toHaveLength(baseGraph.edges.length);
          expect(g.components, `${curve.id} rot=${turns}`).toHaveLength(1);
          expect(g.openEnds, `${curve.id} rot=${turns}`).toHaveLength(baseGraph.openEnds.length);
          expect(g.conflictingOverlaps, `${curve.id} rot=${turns}`).toEqual([]);
        }
        expect(rotateSequential(bp, 4)).toEqual(bp);

        for (const axis of ['x', 'y'] as const) {
          const mirrored = mirrorRailBlueprint(bp, catalog, axis);
          const g = buildRailGraph(mirrored.rails!, catalog);
          expect(g.nodes, `${curve.id} mirror=${axis}`).toHaveLength(baseGraph.nodes.length);
          expect(g.edges, `${curve.id} mirror=${axis}`).toHaveLength(baseGraph.edges.length);
          expect(g.components, `${curve.id} mirror=${axis}`).toHaveLength(1);
          expect(g.openEnds, `${curve.id} mirror=${axis}`).toHaveLength(baseGraph.openEnds.length);
          expect(g.conflictingOverlaps, `${curve.id} mirror=${axis}`).toEqual([]);
          expect(mirrorRailBlueprint(mirrored, catalog, axis)).toEqual(bp);
        }
      }
    });

    it('preserves all 80 signal attachments across all 24 rail shapes under all 4 rotations and X/Y mirrors', () => {
      const rawRails: PlacedRail[] = [];
      for (const entity of signalsTruth.entities) {
        const proto = catalog.getRailway(entity.name);
        if (!proto || (proto.kind !== 'rail' && proto.kind !== 'signal')) continue;
        const direction = entity.direction as SignalDirection;
        const size = proto.footprints?.[direction];
        if (!size) throw new Error(`Missing footprint for ${entity.name}:${direction}`);
        rawRails.push({
          id: entity.entityNumber,
          prototypeId: entity.name,
          tx: entity.position.x - size.width / 2,
          ty: entity.position.y - size.height / 2,
          direction,
        });
      }
      const bp = normalizeTrackFixture(rawRails);
      const baseGraph = buildRailGraph(bp.rails!, catalog);
      expect(baseGraph.nodes).toHaveLength(24);
      expect(baseGraph.signalAttachments).toHaveLength(80);
      expect(baseGraph.unattachedSignals).toEqual([]);
      expect(baseGraph.conflictingOverlaps).toEqual([]);

      for (const turns of [0, 1, 2, 3] as const) {
        const rotated = rotateRailBlueprint(bp, catalog, turns);
        const g = buildRailGraph(rotated.rails!, catalog);
        expect(g.nodes).toHaveLength(24);
        expect(g.signalAttachments).toHaveLength(80);
        expect(g.unattachedSignals).toEqual([]);
        expect(g.conflictingOverlaps).toEqual([]);
        for (const r of g.nodes) {
          expect(r.rail.tx % 2).toBe(0);
          expect(r.rail.ty % 2).toBe(0);
        }
      }
      expect(rotateSequential(bp, 4)).toEqual(bp);

      for (const axis of ['x', 'y'] as const) {
        const mirrored = mirrorRailBlueprint(bp, catalog, axis);
        const g = buildRailGraph(mirrored.rails!, catalog);
        expect(g.nodes).toHaveLength(24);
        expect(g.signalAttachments).toHaveLength(80);
        expect(g.unattachedSignals).toEqual([]);
        expect(g.conflictingOverlaps).toEqual([]);
        for (const r of g.nodes) {
          expect(r.rail.tx % 2).toBe(0);
          expect(r.rail.ty % 2).toBe(0);
        }
        expect(mirrorRailBlueprint(mirrored, catalog, axis)).toEqual(bp);
      }
    });

    it('preserves connected turn-90 curve with entry/exit signals across rotations and mirrors', () => {
      const turn90 = geometryTruth.sanityCurves.find((c: { id: string }) => c.id === 'turn-90')!;
      const curveRails: PlacedRail[] = turn90.segments.map((seg: { name: string; tx: number; ty: number; direction: number }, idx: number) => ({
        id: idx + 1,
        prototypeId: seg.name,
        tx: seg.tx,
        ty: seg.ty,
        direction: seg.direction as RailDirection,
      }));
      // Add attached entry & exit signals along the turn-90 ends (straight:0 at (0,0) and straight:4 at end).
      const baseTrack = normalizeTrackFixture(curveRails);
      const firstRail = baseTrack.rails![0]!;
      const lastRail = baseTrack.rails!.at(-1)!;
      const baseGraphOnly = buildRailGraph(baseTrack.rails!, catalog);
      const firstFrontSlot = baseGraphOnly.nodes.find((n) => n.rail.id === firstRail.id)!.ends[1].inSignal;
      const lastFrontSlot = baseGraphOnly.nodes.find((n) => n.rail.id === lastRail.id)!.ends[0].inSignal;
      const withSignals = normalizeTrackFixture([
        ...baseTrack.rails!,
        { id: 101, prototypeId: 'rail-signal', ...firstFrontSlot },
        { id: 102, prototypeId: 'rail-chain-signal', ...lastFrontSlot },
      ]);

      const initialGraph = buildRailGraph(withSignals.rails!, catalog);
      expect(initialGraph.components).toHaveLength(1);
      expect(initialGraph.signalAttachments).toHaveLength(2);
      expect(initialGraph.unattachedSignals).toEqual([]);

      for (const turns of [0, 1, 2, 3] as const) {
        const g = buildRailGraph(rotateRailBlueprint(withSignals, catalog, turns).rails!, catalog);
        expect(g.components).toHaveLength(1);
        expect(g.edges).toHaveLength(initialGraph.edges.length);
        expect(g.signalAttachments).toHaveLength(2);
        expect(g.unattachedSignals).toEqual([]);
      }
      for (const axis of ['x', 'y'] as const) {
        const mirrored = mirrorRailBlueprint(withSignals, catalog, axis);
        const g = buildRailGraph(mirrored.rails!, catalog);
        expect(g.components).toHaveLength(1);
        expect(g.edges).toHaveLength(initialGraph.edges.length);
        expect(g.signalAttachments).toHaveLength(2);
        expect(g.unattachedSignals).toEqual([]);
        expect(mirrorRailBlueprint(mirrored, catalog, axis)).toEqual(withSignals);
      }
    });
  });

  describe('entity metadata, splitters, rollingStock orientations, ports, and snapToGrid', () => {
    it('transforms splitters (swapping priorities on X/Y mirrors), underground belts, wires, icons, and snapToGrid', () => {
      const bp: WiredBlueprint = {
        id: 'complex-track-bp',
        label: 'Complex',
        description: 'Track with splitters and snap offset',
        width: 16,
        height: 8,
        entities: [
          {
            id: 1,
            prototypeId: 'splitter',
            tx: 2,
            ty: 1,
            dir: 'N',
            splitterInputPriority: 'left',
            splitterOutputPriority: 'right',
            splitterFilterItemId: 'iron-plate',
          },
          {
            id: 2,
            prototypeId: 'underground-belt',
            tx: 4,
            ty: 1,
            dir: 'E',
            undergroundType: 'input',
          },
          {
            id: 3,
            prototypeId: 'assembling-machine-2',
            tx: 6,
            ty: 0,
            dir: 'N',
            recipeId: 'iron-gear-wheel',
            recipeQuality: 'uncommon',
            controlBehavior: { circuit_enabled: true },
          },
          {
            id: 4,
            prototypeId: 'medium-electric-pole',
            tx: 1,
            ty: 2,
            dir: 'N',
          },
        ],
        rails: [
          { id: 10, prototypeId: 'straight-rail', tx: 0, ty: 4, direction: 4 },
          { id: 11, prototypeId: 'rail-signal', tx: 1, ty: 6, direction: 12 },
        ],
        rollingStock: [
          { id: 20, prototypeId: 'locomotive', center: { x: 1, y: 5 }, orientation: 0 },
          { id: 21, prototypeId: 'cargo-wagon', center: { x: 8, y: 5 }, orientation: 0.75 },
        ],
        stockConnections: [
          { stockId: 20, backId: 21 },
          { stockId: 21, frontId: 20 },
        ],
        trainSchedules: [
          { locomotiveIds: [20], records: [{ station: 'Main', waitConditions: [{ type: 'time', ticks: 300 }] }] },
        ],
        ports: [
          { id: 'in-1', side: 'N', tx: 2, ty: 0, direction: 'in', resourceId: 'iron-plate', kind: 'item', ratePerSecond: 15, capacity: 15 },
          { id: 'out-1', side: 'E', tx: 15, ty: 2, direction: 'out', resourceId: 'iron-gear-wheel', kind: 'item', ratePerSecond: 7.5, capacity: 15 },
        ],
        inputs: [{ id: 'in-1', itemId: 'iron-plate', isFluid: false, ratePerSec: 15, laneCount: 2, side: 'top', offsetTile: 2 }],
        outputs: [{ id: 'out-1', itemId: 'iron-gear-wheel', isFluid: false, ratePerSec: 7.5, laneCount: 1, side: 'right', offsetTile: 2 }],
        snapToGrid: { width: 16, height: 8, absolute: true, positionRelativeToGrid: { tx: 2, ty: 4 } },
        powerConnections: [[4, 4]],
        wires: [[3, 1, 4, 1]],
        icons: [{ index: 1, signal: { type: 'item', name: 'iron-plate' } }],
      };

      const mirroredX = mirrorRailBlueprint(bp, catalog, 'x');
      const splitterX = mirroredX.entities.find((e) => e.id === 1)!;
      expect(splitterX).toMatchObject({
        tx: 12,
        ty: 1,
        dir: 'N',
        splitterInputPriority: 'right',
        splitterOutputPriority: 'left',
        splitterFilterItemId: 'iron-plate',
      });
      expect(mirroredX.entities.find((e) => e.id === 2)).toMatchObject({
        tx: 11,
        ty: 1,
        dir: 'W',
        undergroundType: 'input',
      });
      expect(mirroredX.rollingStock).toEqual([
        { id: 20, prototypeId: 'locomotive', center: { x: 15, y: 5 }, orientation: 0 },
        { id: 21, prototypeId: 'cargo-wagon', center: { x: 8, y: 5 }, orientation: 0.25 },
      ]);
      expect(mirroredX.ports).toEqual([
        { id: 'in-1', side: 'N', tx: 13, ty: 0, direction: 'in', resourceId: 'iron-plate', kind: 'item', ratePerSecond: 15, capacity: 15 },
        { id: 'out-1', side: 'W', tx: 0, ty: 2, direction: 'out', resourceId: 'iron-gear-wheel', kind: 'item', ratePerSecond: 7.5, capacity: 15 },
      ]);
      expect(mirroredX.inputs).toEqual([
        { id: 'in-1', itemId: 'iron-plate', isFluid: false, ratePerSec: 15, laneCount: 2, side: 'top', offsetTile: 13 },
      ]);
      expect(mirroredX.outputs).toEqual([
        { id: 'out-1', itemId: 'iron-gear-wheel', isFluid: false, ratePerSec: 7.5, laneCount: 1, side: 'left', offsetTile: 2 },
      ]);
      expect(mirroredX.snapToGrid).toEqual({
        width: 16,
        height: 8,
        absolute: true,
        positionRelativeToGrid: { tx: 14, ty: 4 },
      });
      expect(mirrorRailBlueprint(mirroredX, catalog, 'x')).toEqual(bp);
      expect(codec.encode(mirrorRailBlueprint(mirroredX, catalog, 'x'), catalog)).toBe(codec.encode(bp, catalog));

      const mirroredY = mirrorRailBlueprint(bp, catalog, 'y');
      const splitterY = mirroredY.entities.find((e) => e.id === 1)!;
      expect(splitterY).toMatchObject({
        tx: 2,
        ty: 6,
        dir: 'S',
        splitterInputPriority: 'right',
        splitterOutputPriority: 'left',
      });
      expect(mirroredY.rollingStock).toEqual([
        { id: 20, prototypeId: 'locomotive', center: { x: 1, y: 3 }, orientation: 0.5 },
        { id: 21, prototypeId: 'cargo-wagon', center: { x: 8, y: 3 }, orientation: 0.75 },
      ]);
      expect(mirroredY.snapToGrid).toEqual({
        width: 16,
        height: 8,
        absolute: true,
        positionRelativeToGrid: { tx: 2, ty: 4 },
      });
      expect(mirrorRailBlueprint(mirroredY, catalog, 'y')).toEqual(bp);
      expect(codec.encode(mirrorRailBlueprint(mirroredY, catalog, 'y'), catalog)).toBe(codec.encode(bp, catalog));

      const rot1 = rotateRailBlueprint(bp, catalog, 1);
      expect(rot1.snapToGrid).toEqual({
        width: 8,
        height: 16,
        absolute: true,
        positionRelativeToGrid: { tx: 4, ty: 2 },
      });
      expect(rot1.inputs).toEqual([
        { id: 'in-1', itemId: 'iron-plate', isFluid: false, ratePerSec: 15, laneCount: 2, side: 'right', offsetTile: 2 },
      ]);
      expect(rot1.outputs).toEqual([
        { id: 'out-1', itemId: 'iron-gear-wheel', isFluid: false, ratePerSec: 7.5, laneCount: 1, side: 'bottom', offsetTile: 5 },
      ]);
      expect(rotateSequential(bp, 4)).toEqual(bp);
    });

    it('handles rollingStock orientation edge cases (0, 0.25, 0.5, 0.75, 0.125, 0.875) within [0, 1)', () => {
      const orientations = [0, 0.125, 0.25, 0.5, 0.75, 0.875];
      const bp: SpatialBlueprintIR = {
        id: 'orientations',
        label: 'Orientations',
        width: 10,
        height: 10,
        entities: [],
        inputs: [],
        outputs: [],
        rollingStock: orientations.map((o, i) => ({
          id: i + 1,
          prototypeId: 'locomotive',
          center: { x: 2 + i, y: 5 },
          orientation: o,
        })),
      };

      const cw1 = rotateRailBlueprint(bp, catalog, 1);
      expect(cw1.rollingStock!.map((s) => s.orientation)).toEqual([0.25, 0.375, 0.5, 0.75, 0, 0.125]);
      const mx = mirrorRailBlueprint(bp, catalog, 'x');
      expect(mx.rollingStock!.map((s) => s.orientation)).toEqual([0, 0.875, 0.75, 0.5, 0.25, 0.125]);
      const my = mirrorRailBlueprint(bp, catalog, 'y');
      expect(my.rollingStock!.map((s) => s.orientation)).toEqual([0.5, 0.375, 0.25, 0, 0.75, 0.625]);

      for (const transformed of [cw1, mx, my]) {
        for (const s of transformed.rollingStock!) {
          expect(s.orientation).toBeGreaterThanOrEqual(0);
          expect(s.orientation).toBeLessThan(1);
          expect(Object.is(s.orientation, -0)).toBe(false);
        }
      }
      expect(rotateSequential(bp, 4)).toEqual(bp);
      expect(mirrorRailBlueprint(mx, catalog, 'x')).toEqual(bp);
      expect(mirrorRailBlueprint(my, catalog, 'y')).toEqual(bp);
    });
  });

  describe('a blueprint smaller or larger than its snap cell', () => {
    /** Tiles of the rails and the chest over the whole plane, for the cells around the origin. */
    const tiling = (bp: SpatialBlueprintIR): Set<string> => {
      const { width, height, positionRelativeToGrid: at = { tx: 0, ty: 0 } } = bp.snapToGrid!;
      const found = new Set<string>();
      for (let column = -9; column <= 9; column++) {
        for (let row = -9; row <= 9; row++) {
          const x = column * width + at.tx;
          const y = row * height + at.ty;
          for (const { tx, ty } of bp.entities) found.add(`chest ${2 * (x + tx) + 1},${2 * (y + ty) + 1}`);
          for (const { tx, ty } of bp.rails!) found.add(`rail ${2 * (x + tx) + 2},${2 * (y + ty) + 2}`);
        }
      }
      return found;
    };
    const near = (keys: Iterable<string>) => [...keys].filter((key) => key.split(' ')[1]!.split(',').every((value) => Math.abs(Number(value)) < 60)).sort();
    const move = (keys: Iterable<string>, change: (x: number, y: number) => [number, number]) => near([...keys].map((key) => {
      const [name, place] = key.split(' ') as [string, string];
      const [x, y] = place.split(',').map(Number) as [number, number];
      return `${name} ${change(x, y).join()}`;
    }));
    const make = (width: number, height: number, cell: readonly [number, number], at?: { tx: number; ty: number }): SpatialBlueprintIR => ({
      id: 'cell', label: 'cell', width, height, inputs: [], outputs: [],
      entities: [{ id: 1, prototypeId: 'steel-chest', tx: width - 1, ty: height - 1, dir: 'N' }],
      rails: [{ id: 2, prototypeId: 'straight-rail', tx: 0, ty: 0, direction: 4 }],
      snapToGrid: { width: cell[0], height: cell[1], absolute: true, ...(at && { positionRelativeToGrid: at }) }
    });

    it.each([
      ['equal', make(16, 8, [16, 8], { tx: 2, ty: 4 })], ['smaller', make(8, 4, [16, 12], { tx: 2, ty: 4 })],
      ['smaller without an offset', make(8, 4, [16, 12])], ['larger', make(12, 10, [8, 6], { tx: 2, ty: 4 })]
    ] as const)('turns and mirrors the whole plan of cells: %s', (_, bp) => {
      const plan = tiling(bp);
      expect(near(tiling(rotateRailBlueprint(bp, catalog, 1)))).toEqual(move(plan, (x, y) => [-y, x]));
      expect(near(tiling(rotateRailBlueprint(bp, catalog, 2)))).toEqual(move(plan, (x, y) => [-x, -y]));
      expect(near(tiling(rotateRailBlueprint(bp, catalog, 3)))).toEqual(move(plan, (x, y) => [y, -x]));
      expect(near(tiling(mirrorRailBlueprint(bp, catalog, 'x')))).toEqual(move(plan, (x, y) => [-x, y]));
      expect(near(tiling(mirrorRailBlueprint(bp, catalog, 'y')))).toEqual(move(plan, (x, y) => [x, -y]));
      expect(near(tiling(rotateSequential(bp, 4)))).toEqual(near(plan));
    });
  });

  describe('negative tests and immutability', () => {
    it('throws when mirroring a blueprint that contains a train-stop', () => {
      const station = buildRailwayStation(catalog, {
        station: 'NoMirror',
        mode: 'load',
        itemId: 'iron-plate',
      });
      expect(() => mirrorRailBlueprint(station, catalog, 'x')).toThrow(/train-stop/);
      expect(() => mirrorRailBlueprint(station, catalog, 'y')).toThrow(/train-stop/);
    });

    it('throws parity errors for odd-dimension or off-grid rail blueprints', () => {
      const trackOnly: SpatialBlueprintIR = {
        id: 'track-only',
        label: 'Track Only',
        width: 4,
        height: 4,
        entities: [],
        inputs: [],
        outputs: [],
        rails: [{ id: 1, prototypeId: 'straight-rail', tx: 0, ty: 0, direction: 0 }],
      };

      expect(() => rotateRailBlueprint({ ...trackOnly, width: 5 }, catalog, 1)).toThrow(/odd dimensions/i);
      expect(() => rotateRailBlueprint({ ...trackOnly, height: 5 }, catalog, 1)).toThrow(/odd dimensions/i);
      expect(() => mirrorRailBlueprint({ ...trackOnly, width: 5 }, catalog, 'x')).toThrow(/odd width/i);
      expect(() => mirrorRailBlueprint({ ...trackOnly, height: 5 }, catalog, 'y')).toThrow(/odd height/i);
      expect(() =>
        rotateRailBlueprint(
          { ...trackOnly, rails: [{ id: 1, prototypeId: 'straight-rail', tx: 1, ty: 0, direction: 0 }] },
          catalog,
          1,
        ),
      ).toThrow(/parity/i);
      expect(() =>
        rotateRailBlueprint(
          { ...trackOnly, snapToGrid: { width: 4, height: 4, absolute: true, positionRelativeToGrid: { tx: 1, ty: 0 } } },
          catalog,
          1,
        ),
      ).toThrow(/parity/i);
    });

    it('never mutates input blueprints (verified with deepFreeze and JSON snapshots)', () => {
      const station = buildRailwayStation(catalog, {
        station: 'Frozen',
        mode: 'load',
        itemId: 'iron-plate',
      });
      const frozenStation = deepFreeze(structuredClone(station));
      const stationSnapshot = JSON.stringify(frozenStation);

      const rotatedStation = rotateRailBlueprint(frozenStation, catalog, 1);
      expect(JSON.stringify(frozenStation)).toBe(stationSnapshot);
      rotatedStation.entities[0]!.tx = 999;
      rotatedStation.rails![0]!.tx = 999;
      rotatedStation.ports![0]!.tx = 999;
      expect(JSON.stringify(frozenStation)).toBe(stationSnapshot);

      const trackBp: WiredBlueprint = {
        id: 'frozen-track',
        label: 'Frozen Track',
        width: 4,
        height: 4,
        entities: [{ id: 1, prototypeId: 'splitter', tx: 0, ty: 0, dir: 'N', splitterInputPriority: 'left' }],
        inputs: [],
        outputs: [],
        rails: [{ id: 2, prototypeId: 'curved-rail-a', tx: 2, ty: 0, direction: 0 }],
        rollingStock: [{ id: 3, prototypeId: 'locomotive', center: { x: 3, y: 2 }, orientation: 0 }],
        stockConnections: [{ stockId: 3, frontId: 3 }],
        trainSchedules: [{ locomotiveIds: [3], records: [{ station: 'A', waitConditions: [{ type: 'empty' }] }] }],
        wires: [[1, 1, 1, 2]],
        powerConnections: [[1, 1]],
        icons: [{ index: 1, signal: { name: 'rail' } }],
      };
      const frozenTrack = deepFreeze(structuredClone(trackBp));
      const trackSnapshot = JSON.stringify(frozenTrack);

      const mirrored = mirrorRailBlueprint(frozenTrack, catalog, 'x');
      expect(JSON.stringify(frozenTrack)).toBe(trackSnapshot);
      mirrored.entities[0]!.tx = 999;
      mirrored.rails![0]!.tx = 999;
      mirrored.rollingStock![0]!.center.x = 999;
      mirrored.trainSchedules![0]!.records[0]!.station = 'Mutated';
      expect(JSON.stringify(frozenTrack)).toBe(trackSnapshot);
    });
  });
});
