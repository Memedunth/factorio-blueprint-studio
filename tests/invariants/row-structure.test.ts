import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { WiredBlueprint } from '@fbs/engine';
import type { PlacedEntity } from '@fbs/ir';
import { buildRun, library, targetsOf, withRate } from '../../tools/row-composer/src/gate/campaign';
import { findCouplings, functionalCouplings, stripsOf } from '../../tools/row-composer/src/gate/couplings';
import type { Strip } from '../../tools/row-composer/src/gate/couplings';
import { applyEdit } from '../../tools/row-composer/src/gate/edits';
import { analysisBlueprint } from '../../tools/row-composer/src/gate/p1b';
import { V2_STACKS, assertAdditionsOnly, loneDraft } from '../../tools/row-composer/src/gate/p1c';
import { copyAtRow, staticStructure } from '../../tools/row-composer/src/gate/structure';

/**
 * S-static of the P1-c criterion: mutations of real clean stacks. Every mutation only adds entities (checked by
 * `assertAdditionsOnly`, so it covers nothing), and S must see every link between copies, including an inserter end on
 * an empty tile; copper, a pole area and a beacon one tile short are not links.
 */
const catalog = new VanillaCatalog();
const units = new Map(library().map((unit) => [unit.id, unit]));

interface Stack { blueprint: WiredBlueprint; strips: Strip[]; units: string[] }
const cache = new Map<string, Promise<Stack>>();
/** A generator stack at rate `rate` (the same path as the strategy and the stand campaign). */
function stack(unit: string, rate: number): Promise<Stack> {
  const key = `${unit}@${rate}`;
  if (!cache.has(key)) {
    cache.set(key, (async () => {
      const intent = withRate(units.get(unit)!, rate);
      // The stack explicitly: at 1.001/s the planner now takes a single copy of the capacity workshop.
      const k = Math.ceil(rate / units.get(unit)!.rate - 1e-9);
      const levels = Array.from({ length: k }, () => ({ unit, level: rate / units.get(unit)!.rate / k }));
      const built = await buildRun({ label: '', packed: true, sha256: '', intent, targets: targetsOf(intent), stack: levels }, catalog);
      const blueprint = analysisBlueprint(built, undefined);
      return { blueprint, strips: stripsOf(blueprint, built.groupOfBlock), units: built.units.map(({ id }) => id) };
    })());
  }
  return cache.get(key)!;
}
const AUTOMATION = (): Promise<Stack> => stack('automation-pack-red-compact', 1.001);
const MILITARY = (): Promise<Stack> => stack('military-pack-red-compact', 1.001);

type Add = Omit<PlacedEntity, 'id'>;
const at = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir'] = 'N', extra: Partial<Add> = {}): Add => ({ prototypeId, tx, ty, dir, ...extra });

/** Mutation: only added entities (and wires between them or copper to an existing pole) on top of a real stack. */
function inject({ blueprint, strips, units: own }: Stack, add: Add[], extra: { wires?: Array<[number, number, number, number]>; copper?: Array<[number, number]> } = {}) {
  const mutated = applyEdit(blueprint, { add, ...extra }).blueprint;
  const known = add.every(({ prototypeId }) => { try { catalog.getEntity(prototypeId); return true; } catch { return false; } });
  if (known) assertAdditionsOnly(blueprint, mutated, catalog);
  const report = staticStructure(mutated, strips, catalog, { units: own });
  // Without the S2 extension (only `couplings.ts`): to compare what exactly the extension sees.
  return { ...report, kinds: [...new Set(report.s2.map(({ kind }) => kind))].sort(), legacy: known ? functionalCouplings(findCouplings(mutated, strips, catalog)) : [] };
}

/** The existing pole of copy `copy` closest to the tile (for a copper wire from a new pole). */
function pole({ blueprint, strips }: Stack, copy: number, tx: number, ty: number): number {
  return blueprint.entities.filter((entity) => entity.prototypeId === 'medium-electric-pole' && copyAtRow(strips, entity.ty) === copy)
    .sort((a, b) => Math.hypot(a.tx - tx, a.ty - ty) - Math.hypot(b.tx - tx, b.ty - ty))[0]!.id;
}

describe('S-static: real stacks', () => {
  it('automation ×2 at 1.001/s: copy 0 is rows 0–18, the gap is row 19, copy 1 is rows 20–38', async () => {
    const { strips } = await AUTOMATION();
    expect(strips).toEqual([{ copy: 0, top: 0, bottom: 19 }, { copy: 1, top: 20, bottom: 39 }]);
    expect((await MILITARY()).strips).toEqual([{ copy: 0, top: 0, bottom: 31 }, { copy: 1, top: 34, bottom: 65 }]);
  });

  it('no V2 stack (bottom and top of the range of each homogeneous seam) has an S flag, and every copy is the bytes of a separate workshop', async () => {
    const lone = new Map<string, string>();
    for (const unit of units.values()) {
      const built = await buildRun({ ...loneDraft(unit, 1, false, 'lone'), sha256: '' }, catalog);
      const blueprint = analysisBlueprint(built, undefined);
      lone.set(unit.id, staticStructure(blueprint, stripsOf(blueprint, built.groupOfBlock), catalog).shapes[0]!.sha);
    }
    for (const id of V2_STACKS.flat()) {
      const [, unit, k, , rate] = /^(.+)_x(\d)-(min|max)-([\d.]+)$/.exec(id)!;
      const { blueprint, strips, units: own } = await stack(unit!, Number(rate));
      expect([id, strips.length]).toEqual([id, Number(k)]);
      const report = staticStructure(blueprint, strips, catalog, { units: own, lone });
      expect([id, report.s1, report.s2, report.s4a]).toEqual([id, [], [], []]);
      expect([id, report.s4b.map(({ same }) => same)]).toEqual([id, own.map(() => true)]);
    }
  }, 180_000);
});

describe('S-static: mutations that S must see', () => {
  it('a belt across the seam, side-loading, an underground pair, a splitter', async () => {
    const base = await AUTOMATION();
    const belt = (tx: number, ty: number, dir: PlacedEntity['dir']) => at('fast-transport-belt', tx, ty, dir);
    const across = inject(base, [belt(7, 17, 'S'), belt(7, 18, 'S'), belt(7, 19, 'E'), belt(8, 19, 'E')]);
    expect(across.s2.some(({ kind, from, to }) => kind === 'belt' && from === 0 && to === -1)).toBe(true);
    const sideload = inject(base, [belt(4, 19, 'S')]);
    expect(sideload.s2.some(({ kind, from, to }) => kind === 'belt' && from === -1 && to === 1)).toBe(true);
    const underground = inject(base, [at('fast-underground-belt', 7, 18, 'S', { undergroundType: 'input' }), at('fast-underground-belt', 7, 21, 'S', { undergroundType: 'output' })]);
    expect(underground.s2.filter(({ kind }) => kind === 'underground-belt').map(({ from, to }) => [from, to])).toEqual([[0, 1]]);
    const splitter = inject(base, [belt(6, 18, 'S'), belt(7, 18, 'S'), at('fast-splitter', 6, 19, 'S')]);
    expect(splitter.s2.filter(({ kind, text }) => kind === 'belt' && text.includes('fast-splitter')).map(({ from, to }) => [from, to]).sort()).toEqual([[-1, 1], [-1, 1], [0, -1], [0, -1]]);
  });

  it('inserters (regular, long-handed, bulk) to an entity of another copy', async () => {
    const base = await AUTOMATION();
    // (1,19): from a furnace of copy 0 onto a belt of copy 1 (k1); (7,18) long-handed: from an empty tile onto a belt of
    // copy 1; (4,19) bulk: from a beacon of copy 0 onto a belt of copy 1.
    for (const add of [at('inserter', 1, 19), at('long-handed-inserter', 7, 18), at('bulk-inserter', 4, 19)]) {
      const report = inject(base, [add]);
      expect([add.prototypeId, report.kinds.includes('inserter'), report.s2.some(({ kind, to }) => kind === 'inserter' && to === 1)]).toEqual([add.prototypeId, true, true]);
    }
  });

  it('inserters to an empty tile in the gap are seen only by the S2 extension', async () => {
    const base = await AUTOMATION();
    for (const add of [at('inserter', 7, 18), at('long-handed-inserter', 7, 17), at('bulk-inserter', 8, 18)]) {
      const report = inject(base, [add]);
      expect([add.prototypeId, report.kinds, report.legacy]).toEqual([add.prototypeId, ['inserter-end'], []]);
    }
  });

  it('a pipe across the seam, a pair of underground pipes and a pipe touching a machine fluid port of another copy', async () => {
    const base = await AUTOMATION();
    expect(inject(base, [at('pipe', 7, 17), at('pipe', 7, 18), at('pipe', 7, 19)]).s2.some(({ kind, from, to }) => kind === 'pipe' && from === 0 && to === -1)).toBe(true);
    expect(inject(base, [at('pipe-to-ground', 7, 18, 'N'), at('pipe-to-ground', 7, 21, 'S')]).s2.filter(({ kind }) => kind === 'pipe').map(({ from, to }) => [from, to])).toEqual([[0, 1]]);
    // Chemical plant (6,16) of copy 0 with the sulfuric acid recipe: output port to the south, onto tile (6,19) of the gap.
    const contact = inject(base, [at('chemical-plant', 6, 16, 'N', { recipeId: 'sulfuric-acid' }), at('pipe', 6, 19)]);
    expect(contact.s2.some(({ kind, text }) => kind === 'pipe' && text.includes('chemical-plant'))).toBe(true);
  });

  it('a beacon over a machine with modules of another copy', async () => {
    const military = await MILITARY();
    const gap = inject(military, [at('beacon', 12, 31)]);
    expect(gap.s2.filter(({ kind }) => kind === 'beacon').map(({ to }) => to).sort()).toEqual([0, 1]);
    expect(gap.s4a.length).toBeGreaterThan(0);
    // pu2 ×3 at full load: a beacon in the rows of copy 0 (0,115) covers a furnace (4,120) of copy 1.
    const pu2 = await stack('pu2-red-compact-d1', 6);
    const own = inject(pu2, [at('beacon', 0, 115)]);
    expect(own.s2.some(({ kind, from, to, text }) => kind === 'beacon' && from === 0 && to === 1 && text.includes('electric-furnace@4,120'))).toBe(true);
    expect(own.s4a).toEqual(['electric-furnace@4,120 (copy 1) under beacon@0,115 (copy 0)']);
  }, 60_000);

  it('control wire, heat pipe, roboport, chest, tank (catalog categories outside the S1 list), radar and an unknown entity (not in the catalog: the unknown prototype path)', async () => {
    const base = await AUTOMATION();
    const wire = inject(base, [at('medium-electric-pole', 6, 18), at('medium-electric-pole', 5, 21)], { wires: [[0, 1, 1, 1]] });
    expect([wire.s1.some((text) => text.startsWith('circuit wire')), wire.kinds]).toEqual([true, ['circuit']]);
    for (const [prototype, tx, ty] of [['radar', 7, 17], ['heat-pipe', 7, 17], ['wooden-chest', 7, 17], ['storage-tank', 6, 16], ['no-such-entity', 7, 17]] as const) {
      const report = inject(base, [at(prototype, tx, ty)]);
      expect([prototype, report.s1.length]).toEqual([prototype, 1]);
    }
    expect(inject(base, [at('radar', 7, 17)]).s1).toEqual(['unknown prototype radar@7,17']);
    expect(inject(base, [at('storage-tank', 6, 16)]).s1).toEqual(['storage-tank storage-tank@6,16']);
    const roboport = inject(await MILITARY(), [at('roboport', 11, 60)]);
    expect(roboport.s1).toEqual(['roboport roboport@11,60']);
  });
});

describe('S-static: mutations that S must not see', () => {
  it('a copper wire between copies and a pole area over another copy are only a shared network', async () => {
    const base = await AUTOMATION();
    const copper = inject(base, [at('medium-electric-pole', 5, 21)], { copper: [[0, pole(base, 0, 5, 21)]] });
    expect([copper.s1, copper.s2, copper.s4a, copper.power > 0]).toEqual([[], [], [], true]);
    // A new pole (6,18) of copy 0 powers an inserter (6,21) of copy 1.
    const supply = inject(base, [at('medium-electric-pole', 6, 18)], { copper: [[0, pole(base, 0, 6, 18)]] });
    expect([supply.s1, supply.s2, supply.s4a]).toEqual([[], [], []]);
  });

  it('a beacon whose area ends one tile short of a machine of another copy', async () => {
    const base = await AUTOMATION();
    // Beacon (6,16) of copy 0: the area is rows 13–21, the first machine of copy 1 is in row 22.
    const short = inject(base, [at('beacon', 6, 16)]);
    expect([short.s1, short.s2, short.s4a]).toEqual([[], [], []]);
  });
});
