import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { buildBeltRateLimiter } from '../../../../packages/engine/src/assemblers/mainBus/rateLimiter.js';
import { getEntityFootprint } from '../../../../packages/engine/src/grid/tileGrid.js';
import { shapeLabel } from '../../../../packages/engine/src/rows/workshopFactory.js';
import type { WorkshopUnit } from '../../../../packages/engine/src/rows/workshopPlan.js';
import { workRoot } from '../ingame.js';
import { buildRun, campaignMatrix, library, parseResults, targetsOf, withRate } from './campaign.js';
import type { BuiltRun, CampaignMatrix, CampaignRun } from './campaign.js';
import { expectedOffset, withoutMarker } from './edits.js';
import type { RunEdit } from './edits.js';
import { stripsOf } from './couplings.js';
import { MIN_SHARED, placeOf } from './places.js';

/**
 * Set P1b: new runs that test the copy independence criterion fixed before measuring (`independence.ts`). Each run has
 * a written expectation (`expect`): `clean` must pass the criterion, `coupled` is an artificial coupling between copies
 * that the criterion must detect. The matrix is computed from the stand campaign (the same bytes as in
 * `.work/campaign/matrix.json`); only the choice of runs and the geometry of artificial couplings are written by hand.
 *
 * What is in the set and why:
 * - **Warm-up of single workshops.** (ii) compares a copy with a single workshop on the same game windows, and a single
 *   workshop settles 60–70 windows earlier than a stack. So each single workshop of the set warms up at least to the
 *   measurement start of the campaign run for whose copy it stands (`warmupTicks`, from the campaign log) and has
 *   `-w<window>` in its name. The same workshop at the same place for two runs with different measurement starts is two
 *   runs with the same bytes.
 * - **cA** — `chemical` alone at 0.75025/s: the copy level of both `chemical` stacks that did worst on the old (b2)
 *   (×2 at 1.5005/s and ×4 at 3.001/s), and the closest reference of the mix where `chemical` is at 0.75. No shift.
 * - **cP** — a single workshop at the copy level, placed where a particular stack copy stands relative to the chunk
 *   (chest shift): both copies of the worst pair of each of the 9 runs that exceeded the old (b2), and the last copy of
 *   the stacks with k = 2 and the largest k at the smallest (and for oil, intermediate) load. This gives identity (i) a
 *   pair with the same key and the phase bound (ii) a single reference at the same level.
 * - **cM** — a single workshop at the level of a mix copy for which the campaign has no single workshop of the same
 *   level with a common measurement ≥ 20 windows (`military` 0.6733, EC 0.4594, and also `military` and `automation` at
 *   full load, which settle on their own 70–80 windows earlier than the mix), where that copy stands vertically relative
 *   to the chunk.
 * - **cS** — the same 9 stacks shifted by 5 and by 13 tiles (not multiples of 32): new positions relative to chunks.
 * - **cN** — passive twins of the artificial couplings: the same geometry without the element that carries the item or
 *   fluid. They show that detection in `coupled` comes from the coupling itself, not from new entities nearby.
 * - **k1–k5** — artificial couplings (see `COUPLINGS`); k5 is a coupling smaller than (b1), on copies without a twin with
 *   the same key (shift of 7 tiles), so only the phase bound (ii) can detect it. The five starved copy controls of the
 *   campaign (`campaign-control`) are judged with them and must be detected too. A coupled run counts as detected only
 *   by (a), (b1), (i) or (ii); the static seam check does not count, and a coupling that changed no window (possible for
 *   the shared oil k3, k4) is MISSED without exception (decided before measuring).
 * No run of the set goes into `verifiedRows`.
 */

/** Stack shifts relative to chunks, tiles: not multiples of 32 nor of each other. */
export const P1B_SHIFTS = [5, 13] as const;
const CHUNK = 32;

/** The 9 campaign runs above the old (b2) and their worst pair under the strict reading. */
export const B2_OVER: ReadonlyArray<[run: string, copies: [number, number]]> = [
  ['chemical-pack-red-compact_x2-mid-1.5005', [0, 1]],
  ['chemical-pack-red-compact_x4-min-3.001', [1, 3]],
  ['military-pack-red-compact_x5-max-5', [0, 4]],
  ['military-pack-red-compact_x7-max-7', [0, 5]],
  ['military-pack-red-compact_x8-max-8', [0, 1]],
  ['production-pack-red-compact_x5-min-4.001', [0, 4]],
  ['pu2-red-compact-d1_x3-max-6', [0, 2]],
  ['pu2-red-compact-d1_x5-max-10', [0, 1]],
  ['chemical-pack-red-compact_x2_production-pack-red-compact_x1-exact-1.5-0.5', [0, 1]]
];

const CHEMICAL = 'chemical-pack-red-compact';
/** Level of a `chemical` copy in stacks ×2 at 1.5005/s and ×4 at 3.001/s (1.5005 / 2 = 3.001 / 4). */
export const CHEMICAL_LEVEL = 0.75025;

const short = (unit: string) => unit.replace(/-red-compact(-d1)?/, '').replace(/-pack/, '');
const mod = (value: number) => ((value % CHUNK) + CHUNK) % CHUNK;

/** Blueprint for reading copies: without the marker chest and the rows under it. */
export function analysisBlueprint(built: Pick<BuiltRun, 'blueprint' | 'marker'>, edit: RunEdit | undefined): WiredBlueprint {
  const blueprint = withoutMarker(built.blueprint, built.marker);
  return edit?.shift ? { ...blueprint, height: blueprint.height - 2 * edit.shift } : blueprint;
}

export interface PlacedCopy { run: string; copy: number; unit: string; level: number; top: number; key: string }

/** Place keys of the run's copies: workshop, level, copy entities without poles and its place in the chunk by the shift the stand will give. */
export function copiesOf(run: CampaignRun, built: BuiltRun, catalog: IGameDataCatalog): PlacedCopy[] {
  const blueprint = analysisBlueprint(built, run.edit);
  const offset = expectedOffset(built.blueprint.width, built.blueprint.height);
  return stripsOf(blueprint, built.groupOfBlock).map((strip) => ({
    run: run.id, copy: strip.copy, unit: built.units[strip.copy]!.id, level: built.levels[strip.copy]!, top: strip.top,
    key: placeOf(blueprint, strip, built.units[strip.copy]!.id, built.levels[strip.copy]!, offset, catalog)
  }));
}

/** The entity covering a tile. */
function tile(blueprint: WiredBlueprint, tx: number, ty: number, catalog: IGameDataCatalog): PlacedEntity | undefined {
  return blueprint.entities.find((entity) => {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    return tx >= entity.tx && tx < entity.tx + width && ty >= entity.ty && ty < entity.ty + height;
  });
}

interface Coupling {
  id: string;
  base: string;
  edit: (blueprint: WiredBlueprint, catalog: IGameDataCatalog) => RunEdit;
  why: string;
  size: string;
  /** Shift relative to chunks; `alone` — copies must have no twin with the same key (checked in the matrix). */
  shift?: number;
  alone?: boolean;
  /** Passive twin: the same geometry without the coupling element (indices in `add`), a clean run. */
  passive?: { drop: number[]; why: string };
}

/** Checks that the tile holds the expected entity (or is empty), otherwise the coupling geometry is stale. */
function expectTile(blueprint: WiredBlueprint, catalog: IGameDataCatalog, tx: number, ty: number, want: string | undefined, recipe?: string): void {
  const found = tile(blueprint, tx, ty, catalog);
  const ok = want === undefined ? !found : found?.prototypeId === want && (recipe === undefined || found.recipeId === recipe);
  if (!ok) throw new Error(`tile ${tx},${ty}: ${found ? `${found.prototypeId} ${found.recipeId ?? ''}` : 'empty'} instead of ${want ?? 'empty'} ${recipe ?? ''}`);
}

/** Share of iron plates of the first copy that the quiet coupling k2 carries into the second. */
export const SUBTLE_SHARE = 0.015;
/**
 * Share for k5: D between equal copies is from 0.6 % (the second copy processes no extra plates) to 1.2 % (processes
 * all), that is above the bound (ii) of this pair in the campaign (0.44 %) and below (b1) 1.25 %.
 */
export const PHASE_ONLY_SHARE = 0.006;
/** Shift of k5 relative to chunks: a place no other copy of steel ×2 has, so (i) has no twin. */
export const PHASE_ONLY_SHIFT = 7;

/** Plates from the furnace of copy 0 into the steel furnace of copy 1 via a belt with an engine limiter: share `share` of copy 0 plates (k2, k5). */
function limitedTransfer(share: number) {
  return (blueprint: WiredBlueprint, catalog: IGameDataCatalog): RunEdit => {
    for (const x of [24, 25, 26]) expectTile(blueprint, catalog, x, 9, 'electric-furnace', 'iron-plate');
    for (const x of [18, 19, 20]) expectTile(blueprint, catalog, x, 13, 'electric-furnace', 'steel-plate');
    for (let x = 18; x <= 26; x++) for (const y of [10, 11, 12]) expectTile(blueprint, catalog, x, y, undefined);
    const plates = (blueprint.production ?? []).flatMap(({ outputs }) => outputs).filter(({ itemId }) => itemId === 'iron-plate').reduce((sum, { ratePerSec }) => sum + ratePerSec, 0) / 2;
    const limiter = buildBeltRateLimiter(share * plates, { tx: 20, ty: 10, dir: 'E' }, { tx: 22, ty: 10, dir: 'E' }, { rounding: 'ceil' });
    const belt = (tx: number): Omit<PlacedEntity, 'id'> => ({ prototypeId: 'fast-transport-belt', tx, ty: 11, dir: 'W', ...(tx === 24 && { controlBehavior: limiter.beltControlBehavior }) });
    const add: Array<Omit<PlacedEntity, 'id'>> = [
      { prototypeId: 'inserter', tx: 25, ty: 10, dir: 'N' },
      ...[25, 24, 23, 22, 21, 20, 19].map(belt),
      { prototypeId: 'inserter', tx: 19, ty: 12, dir: 'N' },
      limiter.arithmetic, limiter.decider,
      { prototypeId: 'medium-electric-pole', tx: 22, ty: 12, dir: 'N' }
    ];
    const pole = blueprint.entities.find(({ prototypeId, tx, ty }) => prototypeId === 'medium-electric-pole' && tx === 23 && ty === 17);
    if (!pole) throw new Error('no pole at 23,17');
    // Indices in `add`: belt with limiter — 2 (x = 24), arithmetic — 9, decider — 10, pole — 11.
    const wires = limiter.wires(2, 9, 10).map(([from, a, to, b]): [number, number, number, number] => [from, a, to, b]);
    // The validator sees that the furnace of the first copy is short of plates: that is the coupling.
    return { add, wires, copper: [[11, pole.id]], allowed: ['LANE_STARVATION'] };
  };
}

const COUPLINGS: readonly Coupling[] = [
  {
    id: 'p1b-k1-strong-automation_x2-min-1.001', base: 'automation-pack-red-compact_x2-min-1.001',
    why: 'strong: a yellow inserter in the empty row between the copies takes iron plates from the iron furnace of copy 0 and drops them on the output belt of copy 1',
    size: 'up to ~0.8 plates/s taken from the 1.0 plates/s copy 0 needs: copy 0 output well below plan, iron plates on the science port of copy 1 (foreign items); expected: a or b1, and (i) on both copies',
    edit: (blueprint, catalog) => {
      expectTile(blueprint, catalog, 1, 18, 'electric-furnace', 'iron-plate');
      expectTile(blueprint, catalog, 1, 19, undefined);
      expectTile(blueprint, catalog, 1, 20, 'fast-transport-belt');
      // The inserter faces the tile it takes from.
      // The validator sees this coupling too (foreign plates on the output, fewer plates into the furnace): expected.
      return { add: [{ prototypeId: 'inserter', tx: 1, ty: 19, dir: 'N' }], allowed: ['LANE_WRONG_OUTPUT_RESOURCE', 'LANE_STARVATION'] };
    }
  },
  {
    id: 'p1b-k2-subtle-steel_x2-min-2.97719', base: 'production-pack-red-compact--steel-plate_x2-min-2.97719',
    why: `subtle: in the 3 empty rows between the copies a yellow inserter takes iron plates from an iron furnace of copy 0 onto a 7-tile belt; one belt tile is gated by the 2-combinator rate limiter of the engine; a second inserter feeds the plates into a steel furnace of copy 1; a new pole powers them`,
    size: `${(100 * SUBTLE_SHARE).toFixed(1)} % of the iron plates of copy 0: copy 0 steel -1.5 %, copy 1 steel +1.5 % (spare furnace time at half load), both inside the 2.5 % stand tolerance, so the stand passes; D grows to ~3 % by the end; expected: b1 and (i) on both copies`,
    passive: { drop: [0], why: 'passive twin of k2: the same belt, limiter, pole and second inserter without the first inserter, so nothing leaves copy 0; both copies must equal their step-5 partners window for window' },
    edit: limitedTransfer(SUBTLE_SHARE)
  },
  {
    id: `p1b-k5-phase-steel_x2-min-2.97719-shift${PHASE_ONLY_SHIFT}`, base: 'production-pack-red-compact--steel-plate_x2-min-2.97719', shift: PHASE_ONLY_SHIFT, alone: true,
    why: `below b1: the geometry of k2 with ${(100 * PHASE_ONLY_SHARE).toFixed(1)} % of the iron plates of copy 0, ${PHASE_ONLY_SHIFT} tiles higher relative to the chunks, where no other copy of steel x2 stands, so (i) has no partner`,
    size: `${(100 * PHASE_ONLY_SHARE).toFixed(1)} % of the iron plates of copy 0: D between the copies ${(100 * PHASE_ONLY_SHARE).toFixed(1)}..${(200 * PHASE_ONLY_SHARE).toFixed(1)} %, above the (ii) bound of this pair in step 5 (0.44 %) and below b1; expected: ii (b1 only if D exceeds 1.25 %); (i) has no partner by construction`,
    edit: limitedTransfer(PHASE_ONLY_SHARE)
  },
  {
    id: 'p1b-k3-fluid-chemical_x2-min-1.001', base: 'chemical-pack-red-compact_x2-min-1.001',
    why: 'shared fluid: a chain of pipe-to-ground pairs down the east column of copy 1 joins the crude-oil port pipe of copy 0 (28,43) with the crude-oil port pipe of copy 1 (28,87); every new entity lies in the rows of copy 1, so copy 0 keeps the key of copy 0 of the step-5 run',
    size: 'one crude-oil segment for both refineries, each port still fed at plan: net flow between copies near 0; expected: (i) on copy 0 (its windows differ from the step-5 partner at the same place)',
    passive: { drop: [0, 1], why: 'passive twin of k3: the same chain without its top pair of pipes-to-ground (an unpaired one is a validator error), so it only extends the crude oil of copy 1 from row 53 down; copy 0 must equal its step-5 partner window for window' },
    edit: (blueprint, catalog) => {
      expectTile(blueprint, catalog, 28, 43, 'pipe');
      expectTile(blueprint, catalog, 28, 87, 'pipe');
      // Entry (normal side N, tunnel to the south) and exit (tunnel to the north, normal side S) — pairs no longer than 9 tiles.
      const chain: Array<[number, 'N' | 'S']> = [[44, 'N'], [52, 'S'], [53, 'N'], [62, 'S'], [63, 'N'], [70, 'S'], [71, 'N'], [80, 'S'], [81, 'N'], [86, 'S']];
      for (let y = 44; y <= 86; y++) {
        const found = tile(blueprint, 28, y, catalog);
        if (chain.some(([at]) => at === y) ? found : found?.prototypeId === 'pipe-to-ground') throw new Error(`column 28, row ${y}: ${found?.prototypeId}`);
      }
      return { add: chain.map(([ty, dir]) => ({ prototypeId: 'pipe-to-ground', tx: 28, ty, dir })) };
    }
  }
];

/** Natural flaw: `chemical` above the `advanced-circuit` workshop without a gap joins their crude oil pipes (seam check). */
const NATURAL = { id: 'p1b-k4-natural-chemical-over-ac', stack: [{ unit: CHEMICAL, level: 1 }, { unit: 'production-pack-red-compact--advanced-circuit', level: 0.9999998399999921 }] };

/** Single workshop; `warm` — the window at which the measurement starts of the campaign run for whose copy it stands. */
interface Lone { unit: WorkshopUnit; level: number; chunkY?: number; warm?: number; why: string[] }

/** Stand window, ticks (30 s). */
const WINDOW_TICKS = 1_800;

/** Single workshop at level `level`, placed so that its top is at `chunkY` modulo the chunk (or without shift). */
async function loneRun({ unit, level, chunkY, warm, why }: Lone, packed: boolean, catalog: IGameDataCatalog): Promise<CampaignRun> {
  const intent = withRate(unit, level * unit.rate);
  const label = shapeLabel([unit]);
  const draft: CampaignRun = { id: '', label, packed, sha256: '', intent, targets: targetsOf(intent), width: 0, height: 0, entities: 0, fluids: false, problems: [] };
  const plain = await buildRun(draft, catalog);
  const shift = chunkY === undefined ? 0 : mod(expectedOffset(plain.blueprint.width, plain.blueprint.height).y - chunkY);
  const id = `p1b-alone-${short(unit.id)}-${level.toFixed(6)}${chunkY === undefined ? '' : `-cy${chunkY}`}${warm === undefined ? '' : `-w${warm}`}`;
  return { ...draft, id, ...(shift && { edit: { shift } }), ...(warm !== undefined && { warmupTicks: warm * WINDOW_TICKS }), expect: { kind: 'clean', why: why.join('; ') } };
}

/** A run with ready bytes, sizes and expected shift in the world. */
async function finish(run: CampaignRun, catalog: IGameDataCatalog): Promise<{ run: CampaignRun; built?: BuiltRun }> {
  try {
    const built = await buildRun({ ...run, sha256: '' }, catalog);
    const { width, height, entities } = built.blueprint;
    const problems = built.problems.filter((problem) => problem !== 'bytes differ from the matrix');
    return { run: { ...run, sha256: built.sha256, width, height, entities: entities.length, offset: expectedOffset(width, height), problems }, built };
  } catch (error) {
    return { run: { ...run, problems: [String(error)] } };
  }
}

export interface P1bMatrix extends CampaignMatrix { copies: PlacedCopy[] }

export async function p1bMatrix(catalog: IGameDataCatalog, log: (line: string) => void = () => undefined): Promise<P1bMatrix> {
  const base = await campaignMatrix(catalog);
  const byId = new Map(base.runs.map((run) => [run.id, run]));
  const problems = [...base.problems];
  const build = async (id: string) => {
    const run = byId.get(id);
    if (!run) throw new Error(`No step-5 run ${id}`);
    return { run, built: await buildRun(run, catalog) };
  };
  // Campaign blueprints take hundreds of MB: only copies with place keys are kept.
  const placed = new Map<string, PlacedCopy[]>();
  const info = async (id: string) => {
    if (!placed.has(id)) {
      const { run, built: own } = await build(id);
      placed.set(id, copiesOf(run, own, catalog));
    }
    return placed.get(id)!;
  };
  const units = new Map(library().map((unit) => [unit.id, unit]));
  const packedAlone = (unit: string) => base.runs.find(({ id, label }) => label === shapeLabel([units.get(unit)!]) && /_x1-/.test(id))?.packed ?? false;
  // Measurements of the campaign from its log, game windows: a single workshop warms up to the measurement start of its run.
  const journal = path.join(workRoot, 'campaign', 'results.jsonl');
  const spans = new Map(parseResults(existsSync(journal) ? readFileSync(journal, 'utf8') : '')
    .filter(({ warmupSeconds, measureSeconds }) => warmupSeconds !== undefined && measureSeconds !== undefined)
    .map(({ id, warmupSeconds, measureSeconds }) => [id, { warm: warmupSeconds! / 30, measured: measureSeconds! / 30 }]));
  const lone = new Map<string, Lone>();
  const want = (unit: string, level: number, chunkY: number | undefined, why: string, partner: string) => {
    const warm = spans.get(partner)?.warm;
    if (warm === undefined) problems.push(`${partner}: no measured span in the step-5 journal`);
    const key = `${unit}|${level.toFixed(8)}|${chunkY ?? '-'}|${warm ?? '-'}`;
    const known = lone.get(key);
    if (known) known.why.push(why);
    else lone.set(key, { unit: units.get(unit)!, level, chunkY, ...(warm !== undefined && { warm }), why: [why] });
  };
  const copyAt = async (id: string, copy: number) => {
    const own = (await info(id)).find((entry) => entry.copy === copy)!;
    return { unit: own.unit, level: own.level, chunkY: mod(expectedOffset(byId.get(id)!.width, byId.get(id)!.height).y + own.top) };
  };

  // cA: chemical alone at 0.75025/s without shift.
  want(CHEMICAL, CHEMICAL_LEVEL, undefined, 'cA: chemical alone at 0.75025/s, the copy load of chemical x2 at 1.5005/s and x4 at 3.001/s (both over old b2); warms up to the start of chemical x2 at 1.5005/s', 'chemical-pack-red-compact_x2-mid-1.5005');
  // cP: both copies of the worst pair of each run above the old (b2).
  for (const [id, pair] of B2_OVER) {
    for (const copy of pair) {
      const { unit, level, chunkY } = await copyAt(id, copy);
      want(unit, level, chunkY, `cP: at the place of copy ${copy} of ${id} (worst old-b2 pair)`, id);
    }
  }
  // cP: last copy of stacks with k = 2 and the largest k at the smallest and intermediate load.
  for (const unit of units.values()) {
    const shapes = base.shapes.filter(({ label, k }) => k > 1 && label === shapeLabel(Array<WorkshopUnit>(k).fill(unit)));
    if (!shapes.length) continue;
    const ks = [...new Set([Math.min(...shapes.map(({ k }) => k)), Math.max(...shapes.map(({ k }) => k))])];
    for (const shape of shapes.filter(({ k }) => ks.includes(k))) {
      for (const { name, run } of shape.loads.filter(({ name: load }) => load === 'min' || load === 'mid')) {
        const { level, chunkY } = await copyAt(run, shape.k - 1);
        want(unit.id, level, chunkY, `cP: at the place of the last copy of ${run} (partial load, ${name})`, run);
      }
    }
  }
  // cM: mix copies without a single campaign run at the same level with a common measurement ≥ 20 windows.
  const alone: Array<{ copy: PlacedCopy; span?: { warm: number; measured: number } }> = [];
  for (const run of base.runs) {
    const own = await info(run.id);
    if (own.length === 1) alone.push({ copy: own[0]!, span: spans.get(run.id) });
  }
  const shared = (a?: { warm: number; measured: number }, b?: { warm: number; measured: number }) =>
    (a && b ? Math.min(a.warm + a.measured, b.warm + b.measured) - Math.max(a.warm, b.warm) : 0);
  for (const run of base.runs.filter(({ targets }) => targets.length > 1)) {
    const own = await info(run.id);
    for (let copy = 0; copy < own.length; copy++) {
      const peers = alone.filter((entry) => entry.copy.unit === own[copy]!.unit && Math.abs(entry.copy.level - own[copy]!.level) <= 1e-5 * own[copy]!.level);
      if (peers.some(({ span }) => shared(span, spans.get(run.id)) >= MIN_SHARED)) continue;
      const { unit, level, chunkY } = await copyAt(run.id, copy);
      want(unit, level, chunkY, `cM: mix copy ${copy} of ${run.id}, ${peers.length ? 'whose units alone at this load measure other game windows' : 'at a load step 5 never ran alone'}`, run.id);
    }
  }

  const runs: CampaignRun[] = [];
  const added = new Map<string, PlacedCopy[]>();
  let naturalChunkY: number | undefined;
  const add = async (run: CampaignRun) => {
    const done = await finish(run, catalog);
    runs.push(done.run);
    if (done.built) {
      added.set(done.run.id, copiesOf(done.run, done.built, catalog));
      if (run.id === NATURAL.id) naturalChunkY = mod(expectedOffset(done.built.blueprint.width, done.built.blueprint.height).y + added.get(run.id)![0]!.top);
    }
    problems.push(...done.run.problems.map((problem) => `${run.id}: ${problem}`));
    log(`${run.id}: ${done.run.problems.length ? done.run.problems.join(' | ') : 'ok'}`);
  };
  for (const entry of lone.values()) await add(await loneRun(entry, packedAlone(entry.unit.id), catalog));
  // cS: the same 9 stacks shifted relative to chunks.
  for (const [id] of B2_OVER) {
    const { run } = await build(id);
    for (const shift of P1B_SHIFTS) {
      await add({ ...run, id: `${id}-shift${shift}`, edit: { shift }, expect: { kind: 'clean', why: `cS: ${id} again, ${shift} tiles higher relative to the chunks` } });
    }
  }
  // k1–k3 and passive twins.
  for (const coupling of COUPLINGS) {
    const { run, built: own } = await build(coupling.base);
    let edit: RunEdit;
    try {
      edit = { ...coupling.edit(own.blueprint, catalog), ...(coupling.shift && { shift: coupling.shift }) };
    } catch (error) {
      problems.push(`${coupling.id}: ${String(error)}`);
      continue;
    }
    await add({ ...run, id: coupling.id, edit, expect: { kind: 'coupled', why: coupling.why, size: coupling.size } });
    if (coupling.passive) {
      const { drop, why } = coupling.passive;
      const keep = (index: number) => !drop.includes(index);
      const renumber = (index: number) => index - drop.filter((dropped) => dropped < index).length;
      const passive: RunEdit = {
        add: edit.add!.filter((_, index) => keep(index)),
        ...(edit.wires && { wires: edit.wires.filter(([a, , b]) => keep(a) && keep(b)).map(([a, x, b, y]): [number, number, number, number] => [renumber(a), x, renumber(b), y]) }),
        ...(edit.copper && { copper: edit.copper.filter(([a]) => keep(a)).map(([a, b]): [number, number] => [renumber(a), b]) })
      };
      await add({ ...run, id: coupling.id.replace(/-k(\d)-[a-z]+-/, '-cN$1-passive-'), edit: passive, expect: { kind: 'clean', why } });
    }
  }
  // k4: natural flaw and a single chemical at the place of its chemical copy.
  const chemical = units.get(CHEMICAL)!;
  const natural: CampaignRun = {
    id: NATURAL.id, label: shapeLabel(NATURAL.stack.map(({ unit }) => units.get(unit)!)), packed: true, sha256: '', width: 0, height: 0, entities: 0, fluids: true, problems: [],
    stack: NATURAL.stack, intent: { layoutMode: withRate(chemical, 1).layoutMode, options: withRate(chemical, 1).options, targets: NATURAL.stack.map(({ unit, level }) => ({ itemId: units.get(unit)!.product, ratePerSecond: level * units.get(unit)!.rate })) },
    targets: NATURAL.stack.map(({ unit, level }): [string, number] => [units.get(unit)!.product, level * units.get(unit)!.rate]),
    expect: {
      kind: 'coupled', why: 'natural defect: chemical directly above the advanced-circuit workshop with no gap; their crude-oil pipes touch (the seam check finds it, the validator does not)',
      size: 'one crude-oil segment for both, each port fed at plan; expected: (i) on the chemical copy against the chemical alone placed at the same chunk position'
    }
  };
  await add(natural);
  if (naturalChunkY !== undefined) {
    await add(await loneRun({ unit: chemical, level: 1, chunkY: naturalChunkY, why: [`cP: at the place of the chemical copy of ${NATURAL.id}`] }, packedAlone(CHEMICAL), catalog));
  }

  // Identity pairs: copies with the same key among the stand campaign and the clean runs of the set.
  const copies: PlacedCopy[] = [];
  for (const run of base.runs) copies.push(...await info(run.id));
  for (const run of runs) copies.push(...added.get(run.id) ?? []);
  for (const run of runs) {
    const own = copies.filter((copy) => copy.run === run.id);
    const partners = own.flatMap((copy) => copies.filter((other) => other.key === copy.key && other.run !== run.id && !runs.find(({ id }) => id === other.run)?.expect?.kind.startsWith('coupled'))
      .map((other) => `${copy.copy}=${other.run}#${other.copy}`));
    if (run.expect && partners.length) run.expect.partners = partners;
    if (COUPLINGS.find(({ id }) => id === run.id)?.alone && partners.length) problems.push(`${run.id}: copies have identity partners (${partners.slice(0, 3).join(', ')}), so (ii) is not the only check`);
  }
  return { shapes: [], runs, problems, copies };
}

export function formatP1b({ runs, problems }: CampaignMatrix): string {
  const kinds = (kind: string) => runs.filter(({ expect }) => expect?.kind === kind).length;
  return [
    '| run | expect | shift | min warm-up, windows | world offset | WxH/entities | sha256 | why | identity partners |', '|---|---|---:|---:|---|---|---|---|---|',
    ...runs.map((run) => `| ${run.id} | ${run.expect?.kind} | ${run.edit?.shift ?? 0} | ${run.warmupTicks ? run.warmupTicks / WINDOW_TICKS : '-'} | ${run.offset ? `${run.offset.x},${run.offset.y}` : '-'} | ${run.width}x${run.height}/${run.entities} | ${run.sha256.slice(0, 12)} | `
      + `${run.expect?.why ?? ''}${run.expect?.size ? ` — ${run.expect.size}` : ''} | ${run.expect?.partners?.length ? `${run.expect.partners.length}: ${run.expect.partners.slice(0, 3).join(', ')}${run.expect.partners.length > 3 ? ', ...' : ''}` : '-'} |`),
    '', `${runs.length} runs: ${kinds('clean')} clean, ${kinds('coupled')} coupled (+5 starved-copy controls of campaign-control, already measured); ${problems.length} problems`,
    ...problems.map((problem) => `! ${problem}`)
  ].join('\n');
}
