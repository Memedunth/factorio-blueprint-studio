import { describe, expect, it } from 'vitest';
import { drillResourceDrainShare, loadSpaceAgeCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildMiningField, buildPatchField, createMiningValidation, drillAreas, miningProductivityBonus, MiningRequestError, readSiteBlueprints,
  renderGridToAscii, siteLayout, turnSiteBlueprint
} from '@fbs/engine';
import type { PatchField, PatchFieldRequest, PatchGround } from '@fbs/engine';

/**
 * Drills on ore patches drawn by hand: `:` is ore, `x` another ore, `#` water, a cliff or a building. An electric mining
 * drill is 3×3, digs 5×5 and gives 0.5/s; a big one is 5×5, digs 13×13 and gives 2.5/s; a yellow lane carries 7.5/s.
 */
const catalog = await loadSpaceAgeCatalog();
const codec = new BlueprintCodec();
const perTile = 100;
const electric = { resourceId: 'iron-ore', beltTier: 'yellow', drillId: 'electric-mining-drill', surfaceId: 'nauvis', resourceDrainShare: 1 } as const;

/** The drawing with free land around it; its corner is the map tile `at`. */
function groundOf(rows: readonly string[], at = { tx: 100, ty: -40 }, spare = 12): PatchGround {
  const [width, height] = [Math.max(...rows.map((row) => row.length)) + 2 * spare, rows.length + 2 * spare];
  const tiles = Array.from({ length: width * height }, (_, i) => rows[Math.floor(i / width) - spare]?.[i % width - spare] ?? ' ');
  const layer = (glyph: string, value: number) => Uint32Array.from(tiles, (tile) => tile === glyph ? value : 0);
  return { tx: at.tx - spare, ty: at.ty - spare, width, height, ore: layer(':', perTile), foreign: layer('x', 1), blocked: Uint8Array.from(layer('#', 1)) };
}
const square = (width: number, height: number, fill = ':') => Array.from({ length: height }, () => fill.repeat(width));
/** A round patch: no row or column of it is as long as the next. */
const disc = (radius: number, change = (glyph: string, _x: number, _y: number) => glyph) => Array.from({ length: 2 * radius }, (_, y) =>
  Array.from({ length: 2 * radius }, (_, x) => change(Math.hypot(x + 0.5 - radius, y + 0.5 - radius) < radius ? ':' : ' ', x, y)).join(''));

const build = (ground: PatchGround, more: Partial<PatchFieldRequest> = {}) => buildPatchField({ ...electric, ground, ...more }, catalog);
const errorsOf = (field: PatchField, ground: PatchGround, more: Partial<PatchFieldRequest> = {}) => createMiningValidation({
  resourceId: more.resourceId ?? electric.resourceId, surfaceId: electric.surfaceId, productivityBonus: miningProductivityBonus(catalog, more.productivityLevel ?? 0),
  place: { ground, origin: field.origin, turns: field.turns }
}).run(field.blueprint, catalog).filter(({ severity }) => severity === 'error').map(({ code }) => code);
const codeOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof MiningRequestError ? error.code : error;
  }
  return undefined;
};
const ascii = ({ blueprint }: PatchField) => renderGridToAscii(blueprint, catalog).replaceAll('?', 'D').split('\n');

describe('drills on a real ore patch', () => {
  it('covers a rectangle as the field on ideal ore does', () => {
    // 30×32 is exactly the ore that field asks for: 4 belts with 2 × 10 drills each.
    const ground = groundOf(square(30, 32));
    const field = build(ground);
    const ideal = buildMiningField({ ...electric, area: { width: 30, height: 30 } }, catalog);
    expect(field.blueprint.entities).toEqual(ideal.blueprint.entities);
    expect([field.turns, field.origin]).toEqual([0, { tx: 101, ty: -39 }]);
    expect(field.ore).toEqual({ tiles: 960, amount: 96_000, patchTiles: 960, patchAmount: 96_000 });
    // 80 drills take 40/s: 96 000 ore is gone in 40 minutes.
    expect([field.drillCount, field.deliverableRatePerSecond, field.lifetimeSeconds]).toEqual([80, 40, 2400]);
    expect(field.skipped).toEqual({ mixed: 0, blocked: 0 });
    expect(errorsOf(field, ground)).toEqual([]);
  });

  it('follows a round patch: lines of unequal length, every belt at one edge, one wired row of poles', () => {
    const ground = groundOf(disc(15));
    const field = build(ground);
    expect(errorsOf(field, ground)).toEqual([]);
    expect(field.ore.tiles / field.ore.patchTiles).toBeGreaterThan(0.95);
    expect(ascii(field).join('\n')).toMatchSnapshot();
    expect(field.blueprint.outputs).toHaveLength(field.beltCount);
    // Every drill gives its 0.5/s: no lane is overfull.
    expect(field.blueprint.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(field.drillCount * 0.5, 9);
  });

  it('needs every belt and every pole it has', () => {
    const ground = groundOf(disc(11));
    const field = build(ground);
    for (const removed of field.blueprint.entities.filter(({ prototypeId }) => prototypeId !== electric.drillId)) {
      const entities = field.blueprint.entities.filter((entity) => entity !== removed);
      const powerConnections = field.blueprint.powerConnections!.filter((ids) => !ids.includes(removed.id));
      const errors = errorsOf({ ...field, blueprint: { ...field.blueprint, entities, powerConnections } }, ground);
      expect(errors.length, `${removed.prototypeId} at ${removed.tx}, ${removed.ty}`).toBeGreaterThan(0);
    }
  });

  it('leaves out drills that would put another ore on the belt, and counts them', () => {
    // A slanting border: no offset of the pattern runs along it.
    const ground = groundOf(disc(18, (glyph, x, y) => glyph === ':' && 2 * x + y > 62 ? 'x' : glyph));
    const field = build(ground);
    expect(errorsOf(field, ground)).toEqual([]);
    expect(field.skipped.mixed).toBeGreaterThan(0);
    // One belt in the middle of the patch is far from the copper: nothing is left out on it.
    expect(build(ground, { maxBelts: 1 }).skipped.mixed).toBeLessThan(field.skipped.mixed);
    // On the same ground without copper those drills stand.
    const alone = { ...ground, foreign: new Uint8Array(ground.ore.length) };
    expect(build(alone).drillCount).toBeGreaterThan(field.drillCount);
    expect(errorsOf(build(alone), ground)).toContain('MINING_MIXED_ORE');
  });

  it('keeps the ground free under drills, belts and poles, and in front of every output', () => {
    const shores = [[...square(30, 31), ...square(30, 12, '#')], [...square(30, 12, '#'), ...square(30, 31)],
      square(31, 30).map((row) => row + '#'.repeat(12)), square(31, 30).map((row) => '#'.repeat(12) + row), [...disc(12), ...square(24, 12, '#')]];
    for (const ground of shores.map((rows) => groundOf(rows))) {
      const field = build(ground);
      expect(errorsOf(field, ground)).toEqual([]);
      expect(field.ore.tiles / field.ore.patchTiles).toBeGreaterThan(0.9);
      const { width, height, outputs } = field.blueprint;
      for (const { offsetTile } of outputs) {
        // One tile past the output edge, by hand for each turn.
        const [x, y] = [[offsetTile!, height], [-1, offsetTile!], [width - 1 - offsetTile!, -1], [height, width - 1 - offsetTile!]][field.turns] as [number, number];
        expect(ground.blocked[(field.origin.ty + y - ground.ty) * ground.width + field.origin.tx + x - ground.tx]).toBe(0);
      }
    }
    // A building in the middle costs the drills on it and those behind it on the same belt.
    const taken = groundOf(disc(15, (glyph, x, y) => x >= 13 && x < 16 && y >= 13 && y < 16 ? '#' : glyph));
    const around = build(taken);
    expect(errorsOf(around, taken)).toEqual([]);
    expect(around.skipped.blocked).toBeGreaterThan(0);
    expect(errorsOf(build(groundOf(disc(15))), taken)).toContain('MINING_GROUND_BLOCKED');
  });

  it('turns the belts to the side that suits the patch, and names its place on the map', () => {
    // 12 yellow belts are 84 tiles; along the patch one lane takes 45 tiles of its 84.
    const wide = groundOf(square(84, 20));
    const tall = groundOf(square(20, 84));
    expect([build(wide).turns, build(tall).turns]).toEqual([0, 1]);
    for (const ground of [wide, tall]) {
      const field = build(ground);
      expect([field.beltCount, field.ore.tiles]).toEqual([12, 1680]);
      expect(errorsOf(field, ground)).toEqual([]);
    }
  });

  it('runs the belts to the side the player asks for', () => {
    const ground = groundOf(disc(14));
    for (const [outputSide, turns] of [['S', 0], ['W', 1], ['N', 2], ['E', 3]] as const) {
      const field = build(ground, { outputSide });
      expect(field.turns).toBe(turns);
      expect(errorsOf(field, ground)).toEqual([]);
      expect(field.ore.tiles / field.ore.patchTiles).toBeGreaterThan(0.95);
    }
  });

  it('digs exactly the promised ore when the page turns and places the blueprint', () => {
    for (const change of [(glyph: string) => glyph, (glyph: string, x: number) => x > 20 ? ' ' : glyph, (glyph: string, _: number, y: number) => y > 20 ? '#' : glyph]) {
      const ground = groundOf(disc(18, change));
      const field = build(ground);
      const [{ blueprint }] = readSiteBlueprints(codec.encode(field.blueprint, catalog)) as [ReturnType<typeof readSiteBlueprints>[number]];
      const layout = siteLayout(turnSiteBlueprint(blueprint, field.turns), { catalog, footprints: {} });
      const dug = new Set<number>();
      for (const { x, y, width, height } of drillAreas(layout, catalog)) {
        for (let i = 0; i < width * height; i++) {
          const [tx, ty] = [field.origin.tx + x + i % width - ground.tx, field.origin.ty + y + Math.floor(i / width) - ground.ty];
          if (ground.ore[ty * ground.width + tx]) dug.add(ty * ground.width + tx);
        }
      }
      expect([dug.size, dug.size * perTile]).toEqual([field.ore.tiles, field.ore.amount]);
    }
  });

  it('pipes acid past the gaps between uranium drills', () => {
    const uranium = { resourceId: 'uranium-ore', maxBelts: 1 } as const;
    // A hole in the patch interrupts the drills that hand the acid on.
    const ground = groundOf(disc(14, (glyph, x, y) => Math.hypot(x - 14, y - 12) < 4 ? ' ' : glyph));
    const field = build(ground, uranium);
    expect(errorsOf(field, ground, uranium)).toEqual([]);
    expect(ascii(field).join('\n')).toMatchSnapshot();
    // 0.5 operations/s ÷ 2 s × 1 acid.
    expect(field.requiredFluid).toEqual({ fluidId: 'sulfuric-acid', ratePerSecond: field.drillCount * 0.25 });
    const drills = new Set(field.blueprint.entities.filter(({ prototypeId }) => prototypeId === electric.drillId).map(({ tx, ty }) => `${tx},${ty}`));
    const between = field.blueprint.entities.filter(({ prototypeId, tx, ty }) => prototypeId === 'pipe' && drills.has(`${tx - 1},${ty - 3}`));
    expect(between.length).toBeGreaterThan(0);
    for (const pipe of between) {
      const broken = { ...field, blueprint: { ...field.blueprint, entities: field.blueprint.entities.filter((entity) => entity !== pipe) } };
      expect(errorsOf(broken, ground, uranium)).toContain('MINING_FLUID_DISCONNECTED');
    }
  });

  it('stops at a full lane, says so, and keeps the richest places', () => {
    const rows = square(7, 90);
    const ground = groundOf(rows);
    // The far end is ten times as rich.
    for (let i = 0; i < ground.ore.length; i++) if (ground.ore[i] && i < ground.width * 57) (ground.ore as Uint32Array)[i] = 10 * perTile;
    const only = { maxBelts: 1 };
    const yellow = build(ground, only);
    expect([yellow.drillCount, yellow.deliverableRatePerSecond, yellow.blueprint.height]).toEqual([30, 15, 45]);
    expect(yellow.issues.map(({ code }) => code)).toContain('MINING_BELT_LIMITED');
    expect(yellow.ore.amount).toBeGreaterThan(0.85 * yellow.ore.patchAmount);
    const red = build(ground, { ...only, beltTier: 'red' });
    expect(red.drillCount).toBeGreaterThan(55);
    expect(red.issues.map(({ code }) => code)).not.toContain('MINING_BELT_LIMITED');
    expect([errorsOf(yellow, ground), errorsOf(red, ground)]).toEqual([[], []]);
  });

  it('builds even when two drills already fill a belt', () => {
    // 2.5/s with 30 levels of research is 10/s, more than a yellow lane carries.
    const ground = groundOf(disc(20));
    const fast = { drillId: 'big-mining-drill', productivityLevel: 30 } as const;
    const field = build(ground, fast);
    expect(errorsOf(field, ground, fast)).toEqual([]);
    expect([field.drillCount, field.deliverableRatePerSecond]).toEqual([2 * field.beltCount, 15 * field.beltCount]);
    expect(field.issues.map(({ code }) => code)).toContain('MINING_BELT_LIMITED');
  });

  it('covers scattered ore: a drill is measured by the best place, not by a full area', () => {
    // Two tiles of five, as the scrap of Fulgora: no drill area is half full.
    const ground = groundOf(square(40, 40).map((row, y) => [...row].map((glyph, x) => (x + 2 * y) % 5 < 2 ? glyph : ' ').join('')));
    const field = build(ground);
    expect(errorsOf(field, ground)).toEqual([]);
    expect(field.ore.tiles / field.ore.patchTiles).toBeGreaterThan(0.95);
  });

  it('limits the belts and keeps them side by side on the richest part', () => {
    const ground = groundOf(disc(20));
    const counts = [1, 2, 3].map((maxBelts) => {
      const field = build(ground, { maxBelts });
      expect(errorsOf(field, ground)).toEqual([]);
      return field.beltCount;
    });
    expect(counts).toEqual([1, 2, 3]);
    expect(build(ground, { maxBelts: 50 }).blueprint).toEqual(build(ground).blueprint);
  });

  it('takes the drills, modules and research of the mining field into the rate and the lifetime', () => {
    const ground = groundOf(disc(25));
    const big = { drillId: 'big-mining-drill', resourceDrainShare: drillResourceDrainShare(catalog.dataset, 'big-mining-drill'), beltTier: 'red', moduleId: 'speed-module', productivityLevel: 2 } as const;
    const field = build(ground, big);
    expect(errorsOf(field, ground, big)).toEqual([]);
    expect([field.drillId, field.moduleSlots, field.moduleId]).toEqual(['big-mining-drill', 4, 'speed-module']);
    // 2.5/s, 4 modules of 20 %, and 20 % from research; the deposit loses half of what is dug, and nothing for the research.
    expect(field.ratePerDrill).toBeCloseTo(2.5 * 1.8 * 1.2, 9);
    expect(field.lifetimeSeconds).toBeCloseTo(field.ore.amount / (field.drillCount * 2.5 * 1.8 * 0.5), 6);
    expect(field.blueprint.entities.filter(({ prototypeId }) => prototypeId === 'big-mining-drill').every(({ items }) => items?.length)).toBe(true);
  });

  it('refuses what does not hold one line of drills, and says which request is wrong', () => {
    const refused = (ground: PatchGround, more: Partial<PatchFieldRequest> = {}) => codeOf(() => build(ground, more));
    expect(refused(groundOf(square(3, 3)))).toBe('MINING_NO_DRILL_LINE');
    // One tile is less than a quarter of the five a drill digs across.
    expect(refused(groundOf(square(1, 60)))).toBe('MINING_NO_DRILL_LINE');
    expect(refused(groundOf(square(2, 60)))).toBeUndefined();
    expect(refused(groundOf(square(30, 30, '#')))).toBe('MINING_NO_DRILL_LINE');
    const ground = groundOf(disc(10));
    expect(refused(ground, { maxBelts: 0 })).toBe('MINING_INVALID_REQUEST');
    expect(refused({ ...ground, foreign: new Uint8Array(3) })).toBe('MINING_INVALID_REQUEST');
    expect(refused(ground, { resourceId: 'crude-oil', drillId: undefined })).toBe('MINING_FLUID_RESOURCE');
    expect(refused(ground, { poleId: 'substation' })).toBe('MINING_POLE_UNSUITABLE');
  });

  it('gives the same bytes again and anywhere on the map, and the codec reads them', () => {
    const bytes = (field: PatchField) => codec.encode(field.blueprint, catalog);
    for (const radius of [8, 13, 21]) {
      const here = build(groundOf(disc(radius)));
      const there = build(groundOf(disc(radius), { tx: -731, ty: 902 }));
      expect(bytes(build(groundOf(disc(radius))))).toBe(bytes(here));
      expect(bytes(there)).toBe(bytes(here));
      expect([there.origin.tx - here.origin.tx, there.origin.ty - here.origin.ty]).toEqual([-831, 942]);
      const back = codec.fromDto(codec.decode(bytes(here)), catalog, here.blueprint.id);
      expect(back.entities.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx, ty, dir])).toEqual(here.blueprint.entities.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx, ty, dir]));
      expect(back.wires).toHaveLength(here.blueprint.powerConnections!.length);
    }
  });

  it('stays valid on ragged patches with holes, water and a second ore', { timeout: 60_000 }, () => {
    // A small generator of its own: the same patches in every run.
    let state = 20_27;
    const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
    let built = 0;
    for (let n = 0; n < 60; n++) {
      const [width, height] = [14 + Math.floor(random() * 40), 14 + Math.floor(random() * 40)];
      const blobs = Array.from({ length: 9 }, () => ({ x: random() * width, y: random() * height, r: 3 + random() * 8, glyph: ':::::: x#'[Math.floor(random() * 9)]! }));
      const ground = groundOf(Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) =>
        blobs.findLast((blob) => Math.hypot(x - blob.x, y - blob.y) < blob.r)?.glyph ?? ' ').join('')));
      for (const more of [{}, { resourceId: 'uranium-ore' }, { drillId: 'big-mining-drill' }]) {
        let field: PatchField;
        try {
          field = build(ground, more);
        } catch (error) {
          expect((error as MiningRequestError).code, `${n}`).toBe('MINING_NO_DRILL_LINE');
          continue;
        }
        built++;
        expect(errorsOf(field, ground, more), `${n} ${JSON.stringify(more)}`).toEqual([]);
      }
    }
    expect(built).toBeGreaterThan(120);
  });
});

describe('the rule for the ground under drills', () => {
  const ground = groundOf(disc(12, (glyph, x, y) => y > 18 && x < 30 ? '#' : glyph));
  const field = build(ground);
  const layout = (() => {
    const [{ blueprint }] = readSiteBlueprints(codec.encode(field.blueprint, catalog)) as [ReturnType<typeof readSiteBlueprints>[number]];
    return siteLayout(turnSiteBlueprint(blueprint, field.turns), { catalog, footprints: {} });
  })();
  const at = (x: number, y: number) => (field.origin.ty + y - ground.ty) * ground.width + field.origin.tx + x - ground.tx;
  const changed = (layer: 'ore' | 'foreign' | 'blocked', tiles: readonly number[], value: number): PatchGround => {
    const copy = Uint32Array.from(ground[layer]);
    for (const tile of tiles) copy[tile] = value;
    return { ...ground, [layer]: copy };
  };
  const tilesOf = ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) =>
    Array.from({ length: width * height }, (_, i) => at(x + i % width, y + Math.floor(i / width)));

  it('accepts the field on its own ground, turned as it is', () => {
    expect(field.turns % 2).toBe(1);
    expect(errorsOf(field, ground)).toEqual([]);
  });

  it('finds a drill that lost its ore', () => {
    const [area] = drillAreas(layout, catalog);
    expect(errorsOf(field, changed('ore', tilesOf(area!), 0))).toContain('MINING_NO_ORE');
    // One tile of ore is enough for the rule: how much is worth a drill is a choice of the layout.
    expect(errorsOf(field, changed('ore', tilesOf(area!).slice(1), 0)).filter((code) => code === 'MINING_NO_ORE').length)
      .toBeLessThan(errorsOf(field, changed('ore', tilesOf(area!), 0)).filter((code) => code === 'MINING_NO_ORE').length);
  });

  it('finds another ore at the very corner of a drill area, and none just outside all of them', () => {
    const areas = drillAreas(layout, catalog);
    const top = areas.reduce((a, b) => b.y < a.y || (b.y === a.y && b.x < a.x) ? b : a);
    expect(errorsOf(field, changed('foreign', [at(top.x, top.y)], 1))).toEqual(['MINING_MIXED_ORE']);
    expect(errorsOf(field, changed('foreign', [at(top.x, top.y - 1)], 1))).toEqual([]);
  });

  it('finds every building on a blocked tile', () => {
    for (const body of layout.bodies) expect(errorsOf(field, changed('blocked', [at(body.tx, body.ty)], 1)), body.name).toEqual(['MINING_GROUND_BLOCKED']);
  });

  it('finds a field moved off its place or turned another way', () => {
    const moved = (origin: PatchField['origin'], turns = field.turns) => errorsOf({ ...field, origin, turns }, ground);
    const { tx, ty } = field.origin;
    expect(moved({ tx: tx + 200, ty })).toContain('MINING_GROUND_BLOCKED');
    expect(moved({ tx, ty: ty + 9 })).toContain('MINING_GROUND_BLOCKED');
    expect(moved({ tx, ty }, (field.turns + 2) % 4).length).toBeGreaterThan(0);
  });
});
