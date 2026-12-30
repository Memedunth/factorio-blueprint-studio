import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { ELEVATED_LENGTH_UNITS, ELEVATED_SHAPE_SPECS, RAMP_TILES, BRIDGE_TILES, buildRailBlocks, findRailShapeSpec, getRailBlockedTiles, transformRailSpec } from '@fbs/engine';
import type { PlacedRail, RailDirection } from '@fbs/ir';

interface Location { readonly x: number; readonly y: number; readonly direction: number; readonly layer: string }
interface Fixture {
  readonly shapes: ReadonlyArray<{
    readonly name: string; readonly direction: number; readonly width: number; readonly height: number; readonly length: number;
    readonly ends: Readonly<Record<'front' | 'back', {
      readonly location: Location; readonly inSignal: Location; readonly outSignal: Location;
      readonly extensions: ReadonlyArray<{ readonly name: string; readonly x: number; readonly y: number; readonly direction: number; readonly goal: Location }>;
    }>>;
    readonly blocked: Readonly<Record<string, ReadonlyArray<readonly [number, number]>>>;
  }>;
  readonly pairs: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly bridges: ReadonlyArray<{ readonly count: number; readonly answers: Readonly<Record<string, { readonly ramps: boolean; readonly built: number }>> }>;
}
/** What Factorio does with ramps and elevated rails (`npm run fixtures:gen:elevated-rails`). */
const game = JSON.parse(readFileSync('tests/fixtures/elevated-rails.json', 'utf8')) as Fixture;
const REACH = 20;
const catalog = await loadSpaceAgeCatalog();
const known = new Set(['straight-rail', 'rail-ramp', 'elevated-straight-rail']);

describe('ramps and elevated rails agree with Factorio', () => {
  it.each(game.shapes.map((shape) => [`${shape.name}:${shape.direction}`, shape] as const))('%s', (_, shape) => {
    const spec = findRailShapeSpec(shape.name, shape.direction)!;
    expect(spec.footprint).toEqual({ width: shape.width, height: shape.height });
    expect(catalog.getRailway(shape.name)!.footprints![shape.direction as RailDirection]).toEqual(spec.footprint);
    for (const end of spec.ends) {
      const { location, inSignal, outSignal, extensions } = shape.ends[end.end];
      expect([end.dx2 / 2, end.dy2 / 2, end.dir16]).toEqual([location.x, location.y, location.direction]);
      expect([end.inSignal.dtx + 0.5, end.inSignal.dty + 0.5, end.inSignal.direction]).toEqual([inSignal.x, inSignal.y, inSignal.direction]);
      expect([end.outSignal.dtx + 0.5, end.outSignal.dty + 0.5, end.outSignal.direction]).toEqual([outSignal.x, outSignal.y, outSignal.direction]);
      // Curves and a ramp right behind another ramp are left out.
      const wanted = extensions.filter(({ name }) => known.has(name) && !(name === 'rail-ramp' && shape.name === 'rail-ramp'))
        .map(({ name, direction, x, y, goal }) => [name, direction, x, y, goal.x, goal.y, goal.direction].join());
      const own = end.extensions.map(({ type, direction, dtx, dty, goal }) => {
        const size = findRailShapeSpec(type, direction)!.footprint;
        return [type, direction, dtx + size.width / 2, dty + size.height / 2, goal.dx2 / 2, goal.dy2 / 2, goal.dir16].join();
      });
      expect(own.sort()).toEqual(wanted.sort());
    }
    const chest = Array.isArray(shape.blocked['steel-chest']) ? shape.blocked['steel-chest'] : [];
    const placed: PlacedRail = { id: 1, prototypeId: shape.name, tx: 0, ty: 0, direction: shape.direction as RailDirection };
    expect(getRailBlockedTiles(placed, catalog).map(({ tx, ty }) => `${tx},${ty}`).sort()).toEqual(chest.map(([x, y]) => `${x},${y}`).sort());
    expect(ELEVATED_LENGTH_UNITS[ELEVATED_SHAPE_SPECS.indexOf(spec)]).toBe(Math.round(256 * shape.length));
  });

  it('connect to the rails that the game connects, and share a block with no other', () => {
    for (const [a, others] of Object.entries(game.pairs)) for (const [b, digits] of Object.entries(others)) {
      const [[typeA, directionA], [typeB, directionB]] = [a.split(':'), b.split(':')] as [[string, string], [string, string]];
      if (!known.has(typeB)) continue;
      [...digits].forEach((digit, index) => {
        const [dtx, dty] = [2 * (index % (REACH + 1)) - REACH, 2 * Math.floor(index / (REACH + 1)) - REACH];
        const value = parseInt(digit, 16);
        if (!(value & 1)) return;
        const rail = (id: number, prototypeId: string, direction: string, tx: number, ty: number): PlacedRail => ({ id, prototypeId, tx, ty, direction: Number(direction) as RailDirection });
        const blocks = buildRailBlocks([rail(1, typeA, directionA, 0, 0), rail(2, typeB, directionB, dtx, dty)], catalog);
        const isRampPair = typeA === 'rail-ramp' && typeB === 'rail-ramp';
        if (!isRampPair) expect(`${a} ${b} ${dtx},${dty} ${blocks.joints.length > 0}`).toBe(`${a} ${b} ${dtx},${dty} ${(value & 2) > 0}`);
        if (!isRampPair) expect(blocks.blockCount === 1).toBe((value & 4) > 0);
      });
    }
  });

  it('hold a bridge of sixteen tiles without a support and no longer one', () => {
    const most = Math.max(...game.bridges.map(({ answers }) => answers['4']!.built));
    expect(2 * most).toBe(BRIDGE_TILES);
    expect(game.bridges.filter(({ answers, count }) => answers['4']!.built === count).map(({ count }) => count)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(RAMP_TILES).toBe(16);
  });

  it('turn with their slope', () => {
    for (const { type, direction } of ELEVATED_SHAPE_SPECS) {
      let turned = direction;
      for (let i = 0; i < 4; i++) turned = transformRailSpec(type, turned, 'rot90cw').direction;
      expect(turned).toBe(direction);
    }
    expect(transformRailSpec('rail-ramp', 4, 'mirrorX').direction).toBe(12);
    expect(transformRailSpec('rail-ramp', 4, 'mirrorY').direction).toBe(4);
  });
});
