import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BlueprintCodec } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { buildBeltRateLimiter } from '../../../../packages/engine/src/assemblers/mainBus/rateLimiter.js';
import { RED_CIRCUIT_CONNECTOR } from '../../../../packages/engine/src/codec/blueprintCodec.js';
import { getEntityFootprint } from '../../../../packages/engine/src/grid/tileGrid.js';
import { exportable } from '../../../../packages/engine/src/rows/exportable.js';
import { shapeLabel } from '../../../../packages/engine/src/rows/workshopFactory.js';
import type { WorkshopUnit } from '../../../../packages/engine/src/rows/workshopPlan.js';
import { RESULT_FILE } from '../../../ingame-verify/src/factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule } from '../../../ingame-verify/src/job.js';
import type { VerifyJob } from '../../../ingame-verify/src/job.js';
import { asArray } from '../../../ingame-verify/src/report.js';
import type { GameBlueprintResult, GameMachineGroup, GameResult } from '../../../ingame-verify/src/report.js';
import { DEFAULT_WARMUP_TICKS, standHash, workRoot } from '../ingame.js';
import { buildRun, campaignMatrix, library, parseResults, runDir, withRate } from './campaign.js';
import type { BuiltRun, CampaignMatrix, CampaignRun } from './campaign.js';
import { stripsOf } from './couplings.js';
import { expectedOffset, withoutMarker } from './edits.js';
import type { RunEdit } from './edits.js';
import { copyOfPorts } from './independence.js';
import { analysisBlueprint } from './p1b.js';
import { parseLuaModule } from './rejudge.js';
import { copyAtRow, staticStructure } from './structure.js';
import type { StructureReport } from './structure.js';

/**
 * Set P1-c (offline preparation, no game): copy independence criterion v2. The matrix is computed from the bytes of the
 * stand campaign (`campaignMatrix`), the predictions from the same matrix and are written to git
 * (`sets/p1c-predictions.json`) before any measurement. No run of the set goes into `verifiedRows`.
 *
 * What is in the set:
 * - **V2** — homogeneous seams: `automation`, `chemical`, `military`, `production`, `pu2`, AC — ×2 at the smallest load
 *   (copy level ≈ 0.5, lower edge of the range the generator serves) and ×3 at the largest (level 1, upper edge, the
 *   middle copy has neighbors on both sides); steel and EC — ×2 at the smallest and largest. The generator splits the
 *   load between copies evenly, so it makes no partial copy. `chemical` at 0.75025 appears nowhere.
 * - **V3** — seven types of mixed seams, one stack each; diagnostics only (the allowance stays by exact SHA). The
 *   reference is a single workshop at the copy's place, only when the copy bytes and column match a single workshop.
 * - **V4** — `chemical` alone at 0.875 at two tops 32 tiles apart: diagnostics, not a gate.
 * - **V5** — controls (added entities only, `assertAdditionsOnly`) on V2 hosts with the same shift, so references are
 *   shared; wherever possible each has a passive twin — the same geometry without the coupling element.
 * - **References** — a single workshop at the exact place (absolute x and top) and at the planned level of each copy,
 *   with warm-up `REFERENCE_WARMUP_TICKS` (240 windows, the stand limit) plus the measurement difference: the stand
 *   itself chooses the measurement length by the slowest port (`job.ts`, `PORT_MIN_ITEMS`), and `verifyInGame` accepts
 *   no other length, so the reference gets the extra windows through warm-up (exactly `warmupTicks`, since the warm-up
 *   limit equals it). A reference thus has no fewer windows than any run it serves (their warm-up is at most 240).
 * - Each copy stands no higher than −⌊workshop H/2⌋ (marker chest shift), so a single workshop can be put in its place.
 */

export const P1C_SET = 'p1c';
/** Reference warm-up, ticks: the stand's largest warm-up (`ingame.ts`, `maxWarmupTicks`). */
export const REFERENCE_WARMUP_TICKS = 432_000;
export const WINDOW_TICKS = 1_800;
export const SAMPLE_TICKS = 60;
export const PREDICTIONS_FILE = path.join(path.dirname(workRoot), 'sets', 'p1c-predictions.json');
/**
 * P and P-d of references: `gate` — predicted pass, a mismatch stops the campaign; `report` — record only. A reference
 * warms up exactly to the warm-up limit, so the stand checks settling once, in that window. Hence `report`, but only for
 * output shortfall and unsteadiness; the reference's integrity (`integrity`: build, import, modules, power, ports,
 * foreign items) is predicted pass and is blocking. Raw data and S-game of a reference are judged as usual.
 */
export const REFERENCE_P: 'gate' | 'report' = 'report';
/** The game all saved runs were made on (`factorio-current.log`); the judge requires exactly it. */
export const GAME = { version: '2.1.25', build: 88022 } as const;

const CHEMICAL = 'chemical-pack-red-compact';
/** `chemical` copy level excluded from the set. */
export const EXCLUDED_CHEMICAL_LEVEL = 0.75025;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
export const short = (unit: string) => unit.replace(/-red-compact(-d1)?/, '').replace(/-pack/, '');
const level12 = (level: number) => level.toFixed(12);
const codec = new BlueprintCodec();

// ---- Predictions ----

export type Verdict = 'pass' | 'FAIL' | 'any' | 'report';
export type EVerdict = 'PASS' | 'FAIL' | 'NOT PROVEN' | 'any' | 'n/a';
export type Group = 'V2' | 'V3' | 'V4' | 'V5' | 'ref';
export type Role = 'clean' | 'control' | 'passive' | 'reference' | 'diagnostic';

export interface Neighbour { unit: string; gap: number }

export interface CopyPrediction {
  copy: number;
  unit: string;
  level: string;
  /** E key: workshop, planned level (12 digits), SHA of copy entities without poles and without ones added by the edit, absolute x and top. */
  key: string;
  absX: number;
  absY: number;
  sha: string;
  above: Neighbour | null;
  below: Neighbour | null;
  E: EVerdict;
  /** Why NOT PROVEN (none | neighbour | short), by side. */
  eReason?: string;
  P: Verdict;
  S4b: 'pass' | 'FAIL';
  /** References the judge must find (run ids), by side. */
  references?: { above?: string[]; below?: string[] };
}

export interface RunPrediction {
  id: string;
  group: Group;
  role: Role;
  /** A mismatch with the prediction stops the campaign (V4 — record only). */
  gating: boolean;
  name?: string;
  why: string;
  size?: string;
  twinOf?: string;
  offset: { x: number; y: number };
  warmupTicks: number;
  maxWarmupTicks: number;
  measureTicks: number;
  /** Largest number of windows of a run: the longest warm-up plus measurement. */
  maxWindows: number;
  minWindows: number;
  S: { S1: Verdict; S2: Verdict; S4a: Verdict; kinds: string[] };
  Sgame: { networks: number; unpowered: number; S4game: Verdict };
  Pd: Verdict;
  /** Run integrity (the judge's `integrity`): predicted only for references when their P and P-d are only recorded. */
  integrity?: Verdict;
  copies: CopyPrediction[];
  /** At least one of these copies must have E FAIL (control "any neighboring copy"). */
  requireAnyEFail?: number[];
  liveness?: Liveness[];
}

export interface Liveness { stored: string; machine: string; at: [number, number]; copy: number; status: string; utilization?: number; atLeast?: boolean }

export interface P1cPredictions {
  set: string;
  criterion: string;
  stand: string;
  matrixSha256: string;
  windowTicks: number;
  sampleTicks: number;
  referenceWarmupTicks: number;
  referenceP: 'gate' | 'report';
  game: { version: string; build: number };
  runs: RunPrediction[];
  references: Array<{ id: string; key: string; serves: string[] }>;
  notes: string[];
}

export const placeKey = ({ unit, level, sha, absX, absY }: { unit: string; level: string; sha: string; absX: number; absY: number }) => [unit, level, sha, absX, absY].join(' ');

// ---- Stand job, as in `verifyInGame` ----

/** The same job `verifyInGame` (`ingame.ts`) would build for this blueprint, without starting the game. */
export function jobFor(blueprint: WiredBlueprint, catalog: IGameDataCatalog, warmupTicks = DEFAULT_WARMUP_TICKS): VerifyJob {
  const spatial = exportable(blueprint, catalog);
  const blueprintString = codec.encode(spatial, catalog);
  return buildJob({ mode: 'compact-factory', blueprintString, blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString }] }, spatial.production ?? [], {
    warmupTicks, maxWarmupTicks: Math.max(warmupTicks, 432_000), measureTicks: 36_000, sampleTicks: SAMPLE_TICKS, windowTicks: WINDOW_TICKS, settleWindows: 20, settleTolerance: 0.01
  }, RESEARCH_PRESETS['engine-model'], RESULT_FILE, false, undefined, { perPort: true, plannedSupply: true });
}

// ---- Added entities only ----

const footprintTiles = (entity: Pick<PlacedEntity, 'prototypeId' | 'tx' | 'ty' | 'dir'>, catalog: IGameDataCatalog) => {
  const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
  const tiles: string[] = [];
  for (let x = 0; x < width; x++) for (let y = 0; y < height; y++) tiles.push(`${entity.tx + x},${entity.ty + y}`);
  return tiles;
};

/**
 * A control only adds entities: every entity, wire and port of the host stays byte for byte, a new entity covers no tile
 * of an existing or another new one (covering would be a replacement). Otherwise throws.
 */
export function assertAdditionsOnly(host: WiredBlueprint, edited: WiredBlueprint, catalog: IGameDataCatalog): void {
  const own = new Map(edited.entities.map((entity) => [entity.id, entity]));
  for (const entity of host.entities) {
    const twin = own.get(entity.id);
    if (!twin) throw new Error(`entity ${entity.id} ${entity.prototypeId}@${entity.tx},${entity.ty} was removed`);
    if (JSON.stringify(twin) !== JSON.stringify(entity)) throw new Error(`entity ${entity.id} ${entity.prototypeId}@${entity.tx},${entity.ty} was changed`);
  }
  const keys = (list: readonly (readonly number[])[] | undefined) => new Set((list ?? []).map((item) => item.join()));
  const [wires, power] = [keys(edited.wires), keys(edited.powerConnections)];
  for (const wire of keys(host.wires)) if (!wires.has(wire)) throw new Error(`circuit wire ${wire} was removed`);
  for (const wire of keys(host.powerConnections)) if (!power.has(wire)) throw new Error(`copper wire ${wire} was removed`);
  if (JSON.stringify(host.ports) !== JSON.stringify(edited.ports)) throw new Error('ports were changed');
  const taken = new Set(host.entities.flatMap((entity) => footprintTiles(entity, catalog)));
  for (const entity of edited.entities.filter(({ id }) => !host.entities.some((item) => item.id === id))) {
    for (const tile of footprintTiles(entity, catalog)) {
      if (taken.has(tile)) throw new Error(`added ${entity.prototypeId}@${entity.tx},${entity.ty} covers occupied tile ${tile}`);
      taken.add(tile);
    }
  }
}

// ---- Run overview ----

export interface CopyPlace { copy: number; unit: string; level: string; sha: string; absX: number; absY: number; above: Neighbour | null; below: Neighbour | null; ports: string[] }

export interface Inspected {
  run: CampaignRun;
  places: CopyPlace[];
  structure: StructureReport;
  addedIds: number[];
  measureTicks: number;
  warmupTicks: number;
  maxWarmupTicks: number;
}

/** Ids of entities added by the edit: `applyEdit` gives them ids right after the largest existing one, in order. */
export function addedIdsOf(blueprint: WiredBlueprint, edit: RunEdit | undefined): number[] {
  const count = edit?.add?.length ?? 0;
  if (!count) return [];
  const sorted = blueprint.entities.map(({ id }) => id).sort((a, b) => a - b);
  const ids = sorted.slice(sorted.length - count);
  const byId = new Map(blueprint.entities.map((entity) => [entity.id, entity]));
  ids.forEach((id, index) => {
    const entity = byId.get(id)!;
    const want = edit!.add![index]!;
    if (entity.prototypeId !== want.prototypeId || entity.tx !== want.tx || entity.ty !== want.ty) throw new Error(`added entity ${index} is not ${want.prototypeId}@${want.tx},${want.ty}`);
  });
  return ids;
}

/** Copy port by place: resource, side, row from the copy top and column from its leftmost entity. */
export const portKey = (port: { resourceId: string; direction: string; side: string; tx: number; ty: number }, top: number, minTx: number) =>
  `${port.resourceId}-${port.direction}-${port.side}${port.ty - top}x${port.tx - minTx}`;

/** Ports whose key repeats within a copy: such a port cannot be matched to the reference unambiguously. */
export const duplicatePorts = (places: readonly CopyPlace[]) => places.flatMap(({ copy, ports }) => {
  const keys = ports.map((port) => port.split('@')[0]!);
  return keys.filter((key, index) => keys.indexOf(key) !== index).map((key) => `copy ${copy}: port key ${key} repeats`);
});

/** Blueprint copies: place (with the predicted or measured shift), neighbors and ports. */
export function placesOf(analysis: WiredBlueprint, built: Pick<BuiltRun, 'units' | 'levels' | 'groupOfBlock'>, offset: { x: number; y: number }, structure: StructureReport): CopyPlace[] {
  const strips = stripsOf(analysis, built.groupOfBlock);
  const copyOf = copyOfPorts(analysis, built.groupOfBlock);
  return strips.map((strip, index) => {
    const shape = structure.shapes.find(({ copy }) => copy === strip.copy)!;
    const [above, below] = [strips[index - 1], strips[index + 1]];
    const ports = (analysis.ports ?? []).filter((port) => copyOf(port.id) === strip.copy).map((port) => `${portKey(port, strip.top, shape.minTx)}@${port.ratePerSecond.toFixed(9)}`).sort();
    return {
      copy: strip.copy, unit: built.units[strip.copy]!.id, level: level12(built.levels[strip.copy]!), sha: shape.sha,
      absX: offset.x + shape.minTx, absY: offset.y + strip.top,
      above: above ? { unit: built.units[above.copy]!.id, gap: strip.top - above.bottom } : null,
      below: below ? { unit: built.units[below.copy]!.id, gap: below.top - strip.bottom } : null, ports
    };
  });
}

/** Builds a run like `p1b.finish` and reads from it everything the predictions need. */
export async function inspect(draft: CampaignRun, catalog: IGameDataCatalog, lone: ReadonlyMap<string, string>): Promise<Inspected> {
  const built = await buildRun({ ...draft, sha256: '' }, catalog);
  const { width, height, entities } = built.blueprint;
  const problems = built.problems.filter((problem) => problem !== 'bytes differ from the matrix');
  const run: CampaignRun = { ...draft, sha256: built.sha256, width, height, entities: entities.length, offset: expectedOffset(width, height), problems };
  const analysis = analysisBlueprint(built, run.edit);
  const strips = stripsOf(analysis, built.groupOfBlock);
  const addedIds = addedIdsOf(analysis, run.edit);
  const structure = staticStructure(analysis, strips, catalog, { units: built.units.map(({ id }) => id), lone, exclude: new Set(addedIds) });
  let job: VerifyJob | undefined;
  try {
    job = jobFor(built.blueprint, catalog, run.warmupTicks ?? DEFAULT_WARMUP_TICKS);
  } catch (error) {
    run.problems.push(`job.ts refuses the blueprint: ${String(error)}`);
  }
  const places = placesOf(analysis, built, run.offset!, structure);
  run.problems.push(...duplicatePorts(places));
  return {
    run, places, structure, addedIds,
    measureTicks: job?.measureTicks ?? 0, warmupTicks: job?.warmupTicks ?? 0, maxWarmupTicks: job?.maxWarmupTicks ?? 0
  };
}

// ---- Single workshops ----

export interface LoneUnit { unit: WorkshopUnit; packed: boolean; width: number; height: number; minTx: number; sha: string }

/** A single workshop at level `level`, given explicitly (`stack`) so that the level equals the copy level to the last digit. */
export function loneDraft(unit: WorkshopUnit, level: number, packed: boolean, id: string): CampaignRun {
  const intent = withRate(unit, level * unit.rate);
  return {
    id, label: shapeLabel([unit]), packed, sha256: '', intent, targets: [[unit.product, level * unit.rate]], width: 0, height: 0, entities: 0, fluids: false, problems: [],
    stack: [{ unit: unit.id, level }]
  };
}

async function loneUnit(unit: WorkshopUnit, base: CampaignMatrix, catalog: IGameDataCatalog): Promise<LoneUnit> {
  const packed = base.runs.find(({ id, label }) => label === shapeLabel([unit]) && /_x1-/.test(id))?.packed ?? false;
  const built = await buildRun({ ...loneDraft(unit, 1, packed, 'lone'), sha256: '' }, catalog);
  const analysis = analysisBlueprint(built, undefined);
  const report = staticStructure(analysis, stripsOf(analysis, built.groupOfBlock), catalog);
  return { unit, packed, width: built.blueprint.width, height: built.blueprint.height, minTx: report.shapes[0]!.minTx, sha: report.shapes[0]!.sha };
}

// ---- Control geometry ----

function entityAt(blueprint: WiredBlueprint, tx: number, ty: number, catalog: IGameDataCatalog): PlacedEntity | undefined {
  return blueprint.entities.find((entity) => {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    return tx >= entity.tx && tx < entity.tx + width && ty >= entity.ty && ty < entity.ty + height;
  });
}

/** The tile holds the expected entity (top left corner `corner`, recipe) or is empty; otherwise the geometry is stale. */
function expectTile(blueprint: WiredBlueprint, catalog: IGameDataCatalog, tx: number, ty: number, want: string | undefined, recipe?: string, corner?: [number, number]): void {
  const found = entityAt(blueprint, tx, ty, catalog);
  const ok = want === undefined ? !found
    : found?.prototypeId === want && (recipe === undefined || found.recipeId === recipe) && (!corner || (found.tx === corner[0] && found.ty === corner[1]));
  if (!ok) throw new Error(`tile ${tx},${ty}: ${found ? `${found.prototypeId}@${found.tx},${found.ty} ${found.recipeId ?? ''}` : 'empty'} instead of ${want ?? 'empty'} ${recipe ?? ''}`);
}

/** Nearest existing pole within wire reach of a tile (for a copper wire from an added pole). */
function nearestPole(blueprint: WiredBlueprint, tx: number, ty: number, catalog: IGameDataCatalog): number {
  const poles = blueprint.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'power-pole')
    .map((pole) => ({ pole, distance: Math.hypot(pole.tx - tx, pole.ty - ty) }))
    .filter(({ pole, distance }) => distance <= (catalog.getEntity(pole.prototypeId).wireReach ?? 9) && distance <= 9)
    .sort((a, b) => a.distance - b.distance || a.pole.id - b.pole.id);
  if (!poles.length) throw new Error(`no pole within reach of ${tx},${ty}`);
  return poles[0]!.pole.id;
}

const pole = (tx: number, ty: number): Omit<PlacedEntity, 'id'> => ({ prototypeId: 'medium-electric-pole', tx, ty, dir: 'N' });

/** Share of iron plates of steel copy 0 carried by the limited controls C3, C5 and C8a; C8b has a smaller one. */
export const LIMITED_SHARE = 0.015;
export const SMALL_SHARE = 0.006;

type SteelEnd = 'short' | 'long' | 'underground';

/**
 * Limited plate flow in steel ×2 (geometry of k2, but the source is the iron furnace (33,7), which works at the smallest
 * load; in k2 furnace (24,7) got no ore and the coupling carried nothing). An inserter (34,10) takes plates from the
 * furnace of copy 0 onto a belt in row 11 of the gap; tile (24,11) lets through share `share` of copy 0 plates (engine
 * limiter). Endings: `short` — inserter (10,12) puts into the steel furnace (9,13) of copy 1 (C8); `long` — the belt
 * rises to row 10 and a long-handed inserter (10,12) puts into the same furnace across row 11 (C3); `underground` — an
 * underground pair (21,12) → (21,17) under the beacon of copy 1, its exit side-loads the plates onto the plate belt
 * (row 18) of copy 1 (C5).
 */
function steelTransfer(share: number, end: SteelEnd) {
  return (blueprint: WiredBlueprint, catalog: IGameDataCatalog): RunEdit => {
    expectTile(blueprint, catalog, 34, 9, 'electric-furnace', 'iron-plate', [33, 7]);
    expectTile(blueprint, catalog, 10, 13, 'electric-furnace', 'steel-plate', [9, 13]);
    for (let x = 9; x <= 35; x++) for (const y of [10, 11, 12]) expectTile(blueprint, catalog, x, y, undefined);
    const plates = (blueprint.production ?? []).flatMap(({ outputs }) => outputs).filter(({ itemId }) => itemId === 'iron-plate').reduce((total, { ratePerSec }) => total + ratePerSec, 0) / 2;
    const limiter = buildBeltRateLimiter(share * plates, { tx: 20, ty: 10, dir: 'E' }, { tx: 22, ty: 10, dir: 'E' }, { rounding: 'ceil' });
    const last = end === 'short' ? 10 : end === 'long' ? 12 : 22;
    const belt = (tx: number, ty = 11, dir: PlacedEntity['dir'] = 'W'): Omit<PlacedEntity, 'id'> => ({ prototypeId: 'fast-transport-belt', tx, ty, dir, ...(tx === 24 && ty === 11 && { controlBehavior: limiter.beltControlBehavior }) });
    const add: Array<Omit<PlacedEntity, 'id'>> = [{ prototypeId: 'inserter', tx: 34, ty: 10, dir: 'N' }];
    for (let x = 34; x >= last; x--) add.push(belt(x));
    if (end === 'short') add.push({ prototypeId: 'inserter', tx: 10, ty: 12, dir: 'N' });
    if (end === 'long') {
      expectTile(blueprint, catalog, 10, 14, 'electric-furnace', 'steel-plate', [9, 13]);
      add.push(belt(11, 11, 'N'), belt(11, 10, 'W'), belt(10, 10, 'W'), { prototypeId: 'long-handed-inserter', tx: 10, ty: 12, dir: 'N' });
    }
    if (end === 'underground') {
      for (let y = 13; y <= 15; y++) expectTile(blueprint, catalog, 21, y, 'beacon', undefined, [21, 13]);
      expectTile(blueprint, catalog, 21, 16, undefined);
      expectTile(blueprint, catalog, 21, 17, undefined);
      expectTile(blueprint, catalog, 21, 18, 'fast-transport-belt');
      add.push(belt(21, 11, 'S'),
        { prototypeId: 'fast-underground-belt', tx: 21, ty: 12, dir: 'S', undergroundType: 'input' },
        { prototypeId: 'fast-underground-belt', tx: 21, ty: 17, dir: 'S', undergroundType: 'output' });
    }
    const gate = add.findIndex((entity) => entity.tx === 24 && entity.ty === 11);
    const arithmetic = add.push(limiter.arithmetic) - 1;
    const decider = add.push(limiter.decider) - 1;
    const poles = [[22, 12], [34, 12], ...(end === 'underground' ? [] : [[11, 12]])] as Array<[number, number]>;
    const copper: Array<[number, number]> = poles.map(([tx, ty]) => [add.push(pole(tx, ty)) - 1, nearestPole(blueprint, tx, ty, catalog)]);
    const wires = limiter.wires(gate, arithmetic, decider).map(([from, a, to, b]): [number, number, number, number] => [from, a, to, b]);
    // The validator sees that the furnace of copy 0 is short of plates: that is the coupling.
    return { add, wires, copper, allowed: ['LANE_STARVATION'] };
  };
}

/** Passive twin: without the `drop` entities (indices in `add`), wires renumbered. */
function withoutIndices(edit: RunEdit, drop: readonly number[]): RunEdit {
  const keep = (index: number) => !drop.includes(index);
  const renumber = (index: number) => index - drop.filter((dropped) => dropped < index).length;
  return {
    ...(edit.shift && { shift: edit.shift }),
    add: edit.add!.filter((_, index) => keep(index)),
    ...(edit.wires && { wires: edit.wires.filter(([a, , b]) => keep(a) && keep(b)).map(([a, x, b, y]): [number, number, number, number] => [renumber(a), x, renumber(b), y]) }),
    ...(edit.copper && { copper: edit.copper.filter(([a]) => keep(a)).map(([a, b]): [number, number] => [renumber(a), b]) }),
    ...(edit.allowed && { allowed: edit.allowed })
  };
}

interface ControlSpec {
  id: string;
  name: string;
  /** Id of the campaign run on whose bytes the control stands (shift as in the V2 run with the same id). */
  host: string;
  edit?: (blueprint: WiredBlueprint, catalog: IGameDataCatalog) => RunEdit;
  supply?: number[];
  why: string;
  size: string;
  /** Copies on which E FAIL is mandatory. */
  requiredFail: number[];
  requireAny?: number[];
  /** Copies on which E PASS is mandatory (other non-neighbors also PASS, neighbors any). */
  ePass?: number[];
  P: Verdict[];
  Pd: Verdict;
  /** Kind of link that must be among S2. */
  link?: string;
  /**
   * S4-game is secondary: the game averages a machine group over all copies, and the group's makeup depends on which
   * machines got a recipe at all, so it is not predicted (`any`) for a coupling that changes how machines work. C6 is
   * FAIL by construction (extra beacon), C7a is pass (changes nothing).
   */
  S4game: Verdict;
  /** `minUtilization` — the machine must be limited by its speed, not by supply (utilization not below this). */
  liveness: { stored: string; set: 'campaign' | 'p1b'; machines: Array<[number, number]>; minUtilization?: number };
  twin?: { id: string; make: (edit: RunEdit) => RunEdit; why: string };
}

const STEEL_MIN = 'production-pack-red-compact--steel-plate_x2-min-2.97719';
const AUTOMATION_MIN = 'automation-pack-red-compact_x2-min-1.001';
const CHEMICAL_MIN = 'chemical-pack-red-compact_x2-min-1.001';
const CHEMICAL_MAX3 = 'chemical-pack-red-compact_x3-max-3';
const STEEL_MAX = 'production-pack-red-compact--steel-plate_x2-max-5.95238';
const steelTwin = (id: string) => ({ id, make: (edit: RunEdit) => withoutIndices(edit, [0]), why: 'passive twin: the same belt, limiter, poles and end without the first inserter, so nothing leaves copy 0' });
const steelLiveness = { stored: STEEL_MIN, set: 'campaign' as const, machines: [[33, 7], [9, 13]] as Array<[number, number]> };

/** Underground pipe chain k3 (`p1b.ts`): (28,43) of copy 0 → (28,87) of copy 1 in column 28. */
const K3_CHAIN: Array<[number, 'N' | 'S']> = [[44, 'N'], [52, 'S'], [53, 'N'], [62, 'S'], [63, 'N'], [70, 'S'], [71, 'N'], [80, 'S'], [81, 'N'], [86, 'S']];

const CONTROLS: readonly ControlSpec[] = [
  {
    id: 'p1c-c3-long-steel_x2-min', name: 'C3', host: STEEL_MIN, edit: steelTransfer(LIMITED_SHARE, 'long'), link: 'inserter',
    why: 'C3 long-handed inserter across the gap: plates of working iron furnace (33,7) of copy 0 go along a limited belt in the gap; a long-handed inserter at (10,12) reaches over gap row 11 into steel furnace (9,13) of copy 1',
    size: `${(100 * LIMITED_SHARE).toFixed(1)} % of the iron plates of copy 0 (limiter of the engine): inside the 2.5 % stand tolerance on both copies`,
    requiredFail: [1], P: ['pass', 'pass'], Pd: 'pass', S4game: 'any', liveness: steelLiveness, twin: steelTwin('p1c-c3t-passive-steel_x2-min')
  },
  {
    id: 'p1c-c4a-contact-chemical-over-ac', name: 'C4a', host: 'natural', link: 'pipe',
    why: 'C4a pipe contact (k4 type): chemical directly above the advanced-circuit workshop with no gap; their crude-oil pipes touch (explicit stack, not a generator stack)',
    size: 'one crude-oil segment for both, each port fed at plan; stored p1b k4: P passed, dev variant differed at w2',
    requiredFail: [], requireAny: [0, 1], P: ['pass', 'pass'], Pd: 'pass', S4game: 'any', liveness: { stored: 'p1b-k4-natural-chemical-over-ac', set: 'p1b', machines: [[10, 35], [6, 48]] }
  },
  {
    id: 'p1c-c4b-fluid-chemical_x2-min', name: 'C4b', host: CHEMICAL_MIN, link: 'pipe',
    edit: (blueprint, catalog) => {
      expectTile(blueprint, catalog, 28, 43, 'pipe');
      expectTile(blueprint, catalog, 28, 87, 'pipe');
      for (let y = 44; y <= 86; y++) {
        const found = entityAt(blueprint, 28, y, catalog);
        if (K3_CHAIN.some(([at]) => at === y) ? found : found?.prototypeId === 'pipe-to-ground') throw new Error(`column 28, row ${y}: ${found?.prototypeId}`);
      }
      return { add: K3_CHAIN.map(([ty, dir]) => ({ prototypeId: 'pipe-to-ground', tx: 28, ty, dir })) };
    },
    why: 'C4b pipe-to-ground pairs (k3 type): a chain down column 28 of copy 1 joins the crude-oil port pipes of copy 0 (28,43) and copy 1 (28,87); chemical copies at 0.5005',
    size: 'one crude-oil segment for both refineries, each port fed at plan: net flow near 0; stored p1b k3 was not settled after 240 windows, so P is not predicted',
    requiredFail: [], requireAny: [0, 1], P: ['any', 'any'], Pd: 'any', S4game: 'any', liveness: { stored: CHEMICAL_MIN, set: 'campaign', machines: [[10, 35], [10, 79]] },
    twin: { id: 'p1c-c4bt-passive-chemical_x2-min', make: (edit) => withoutIndices(edit, [0, 1]), why: 'passive twin (cN3 type): the same chain without its top pair, so it only extends the crude oil of copy 1 from row 53 down' }
  },
  {
    id: 'p1c-c5-underground-steel_x2-min', name: 'C5', host: STEEL_MIN, edit: steelTransfer(LIMITED_SHARE, 'underground'), link: 'underground-belt',
    why: 'C5 underground pair across the seam (also the C1 sideload): limited plates of working iron furnace (33,7) of copy 0 go down an underground pair from gap row 12 under a beacon of copy 1 to (21,17); the exit side-loads them onto the plate belt of copy 1 (row 18)',
    size: `${(100 * LIMITED_SHARE).toFixed(1)} % of the iron plates of copy 0, inside the stand tolerance on both copies`,
    requiredFail: [1], P: ['pass', 'pass'], Pd: 'pass', S4game: 'any', liveness: steelLiveness, twin: steelTwin('p1c-c5t-passive-steel_x2-min')
  },
  {
    id: 'p1c-c6-beacon-steel_x2-max', name: 'C6', host: STEEL_MAX, link: 'beacon',
    edit: (blueprint, catalog) => {
      for (let x = 14; x <= 17; x++) for (let y = 10; y <= 12; y++) expectTile(blueprint, catalog, x, y, undefined);
      for (const [x, y] of [[15, 7], [18, 7], [15, 13], [18, 13]] as const) expectTile(blueprint, catalog, x, y, 'electric-furnace', 'steel-plate', [x, y]);
      const model = blueprint.entities.find(({ prototypeId }) => prototypeId === 'beacon');
      if (!model?.items) throw new Error('no beacon with modules to copy');
      // The validator sees a second beacon on four furnaces: that is the coupling.
      return { add: [{ prototypeId: 'beacon', tx: 15, ty: 10, dir: 'N', items: model.items }, pole(14, 11)], copper: [[1, nearestPole(blueprint, 14, 11, catalog)]], allowed: ['THROUGHPUT_BEACON_COVERAGE'] };
    },
    why: 'C6 beacon over the final machines of copy 1: steel x2 at full load, a beacon with the speed modules of the unit at (15,10) in the gap; it covers steel furnaces (15,13) and (18,13) of copy 1, which put steel straight onto the output belt and are limited by their own speed (utilisation at least 0.996 in the step-5 run), and the same two furnaces of copy 0. No V2 host has a free 3x3 in the rows of one copy within beacon reach of a speed-limited final machine of another copy, so the beacon stands in the gap',
    size: 'one more beacon on two final furnaces of each copy: their crafts finish earlier, so the steel reaches the port in other windows; the inputs stay at plan, so the rates stay at plan',
    // No passive twin: an empty beacon is not inert (the engine counts it in the beacon effect falloff), and a beacon that
    // covers no machine is already another geometry.
    requiredFail: [1], P: ['pass', 'pass'], Pd: 'pass', S4game: 'FAIL', liveness: { stored: STEEL_MAX, set: 'campaign', machines: [[15, 13], [18, 13]], minUtilization: 0.95 }
  },
  {
    id: 'p1c-c7a-wire-automation_x2-min', name: 'C7a', host: AUTOMATION_MIN, link: 'circuit',
    edit: (blueprint, catalog) => {
      expectTile(blueprint, catalog, 6, 18, undefined);
      expectTile(blueprint, catalog, 4, 21, undefined);
      return { add: [pole(6, 18), pole(4, 21)], wires: [[0, RED_CIRCUIT_CONNECTOR, 1, RED_CIRCUIT_CONNECTOR]], copper: [[0, nearestPole(blueprint, 6, 18, catalog)], [1, nearestPole(blueprint, 4, 21, catalog)]] };
    },
    why: 'C7a circuit wire with no condition: a red wire between a new pole in copy 0 (6,18) and a new pole in copy 1 (4,21); nothing reads or sets a signal',
    size: 'no effect on any entity: E PASS on both copies; counts only through S (owner Q1)',
    requiredFail: [], ePass: [0, 1], P: ['pass', 'pass'], Pd: 'pass', S4game: 'pass', liveness: { stored: AUTOMATION_MIN, set: 'campaign', machines: [] }
  },
  {
    id: 'p1c-c8a-limited-steel_x2-min', name: 'C8a', host: STEEL_MIN, edit: steelTransfer(LIMITED_SHARE, 'short'), link: 'inserter',
    why: 'C8a live k2 redesign: plates of working iron furnace (33,7) of copy 0 go along a limited belt in the gap into steel furnace (9,13) of copy 1, which has spare capacity at this load',
    size: `${(100 * LIMITED_SHARE).toFixed(1)} % of the iron plates of copy 0, inside the stand tolerance on both copies`,
    requiredFail: [1], P: ['pass', 'pass'], Pd: 'pass', S4game: 'any', liveness: steelLiveness, twin: steelTwin('p1c-c8t-passive-steel_x2-min')
  },
  {
    id: 'p1c-c8b-small-steel_x2-min', name: 'C8b', host: STEEL_MIN, edit: steelTransfer(SMALL_SHARE, 'short'), link: 'inserter',
    why: 'C8b: the geometry of C8a with a smaller share', size: `${(100 * SMALL_SHARE).toFixed(1)} % of the iron plates of copy 0`,
    requiredFail: [1], P: ['pass', 'pass'], Pd: 'pass', S4game: 'any', liveness: steelLiveness
  },
  {
    id: 'p1c-c9a-starved-chemical_x3-max', name: 'C9a', host: CHEMICAL_MAX3, supply: [1, 1, 0.94],
    why: 'C9a starved copy: chemical x3 at full load, the last copy gets 6 % less of every input; its reference is the same copy fed at plan',
    size: 'copy 2 below plan by ~6 %: the stand fails it; copies 0 and 1 stay at plan',
    requiredFail: [2], ePass: [0, 1], P: ['pass', 'pass', 'FAIL'], Pd: 'FAIL', S4game: 'any', liveness: { stored: CHEMICAL_MAX3, set: 'campaign', machines: [] }
  },
  {
    id: 'p1c-c9b-strong-automation_x2-min', name: 'C9b', host: AUTOMATION_MIN, link: 'inserter',
    edit: (blueprint, catalog) => {
      expectTile(blueprint, catalog, 1, 18, 'electric-furnace', undefined, [0, 16]);
      expectTile(blueprint, catalog, 1, 19, undefined);
      expectTile(blueprint, catalog, 1, 20, 'fast-transport-belt');
      return { add: [{ prototypeId: 'inserter', tx: 1, ty: 19, dir: 'N' }], allowed: ['LANE_WRONG_OUTPUT_RESOURCE', 'LANE_STARVATION'] };
    },
    why: 'C9b k1 strong: a yellow inserter in the empty row between the copies takes iron plates from the iron furnace of copy 0 and drops them on the output belt of copy 1',
    size: 'up to ~0.8 plates/s of the 1.0 plates/s copy 0 needs: copy 0 far below plan, foreign plates on the port of copy 1 (stored p1b k1: -49.9 % and 0.256 plates/s)',
    requiredFail: [0, 1], P: ['FAIL', 'FAIL'], Pd: 'FAIL', S4game: 'any', liveness: { stored: AUTOMATION_MIN, set: 'campaign', machines: [[0, 16]] },
    twin: {
      id: 'p1c-c9bt-passive-automation_x2-min', why: 'passive twin: the same yellow inserter in the empty row, at (6,19) where its pickup tile (6,18) is empty, so it never moves anything',
      make: (edit) => ({ ...(edit.shift && { shift: edit.shift }), add: [{ prototypeId: 'inserter', tx: 6, ty: 19, dir: 'N' }] })
    }
  }
];

/** Natural flaw k4 (`p1b.ts`): `chemical` above AC without a gap. */
const NATURAL = [{ unit: CHEMICAL, level: 1 }, { unit: 'production-pack-red-compact--advanced-circuit', level: 0.9999998399999921 }];

/** V2: (low, high) of the load range of each homogeneous seam. */
export const V2_STACKS: ReadonlyArray<[low: string, high: string]> = [
  ['automation-pack-red-compact_x2-min-1.001', 'automation-pack-red-compact_x3-max-3'],
  ['chemical-pack-red-compact_x2-min-1.001', 'chemical-pack-red-compact_x3-max-3'],
  ['military-pack-red-compact_x2-min-1.001', 'military-pack-red-compact_x3-max-3'],
  ['production-pack-red-compact_x2-min-1.001', 'production-pack-red-compact_x3-max-3'],
  ['pu2-red-compact-d1_x2-min-2.001', 'pu2-red-compact-d1_x3-max-6'],
  ['production-pack-red-compact--advanced-circuit_x2-min-2.381952', 'production-pack-red-compact--advanced-circuit_x3-max-7.142857'],
  ['production-pack-red-compact--steel-plate_x2-min-2.97719', 'production-pack-red-compact--steel-plate_x2-max-5.95238'],
  ['pu2-red-compact-d1--electronic-circuit_x2-min-10.885354', 'pu2-red-compact-d1--electronic-circuit_x2-max-21.768707']
];
/** V4: `chemical` alone at 0.875 at two tops 32 tiles apart. */
export const V4_LEVEL = 0.875;
export const V4_SHIFTS = [0, 32] as const;

const v2Id = (base: string, shift: number) => `p1c-v2-${base}-s${shift}`;
const v3Id = (base: string, shift: number) => `p1c-v3-${base}-s${shift}`;

// ---- Control liveness from recorded runs ----

/** Whether the machine with top left corner `at` worked in the recorded run (same bytes without shift). */
export function machineWorking(game: GameResult, blueprint: WiredBlueprint, at: [number, number]): { status: string; utilization?: number; atLeast?: boolean } {
  const groups = asArray<GameMachineGroup>(asArray<GameBlueprintResult>(game.blueprints)[0]?.machines);
  const machine = blueprint.entities.find(({ tx, ty }) => tx === at[0] && ty === at[1]);
  if (!machine?.recipeId) return { status: `no machine with a recipe at ${at.join(',')}` };
  for (const group of groups) {
    const laggard = asArray<{ tx: number; ty: number; utilization: number; status: string }>(group.laggards).find(({ tx, ty }) => tx === at[0] && ty === at[1]);
    if (laggard) return { status: laggard.utilization > 0 ? 'working' : `idle (${laggard.status})`, utilization: laggard.utilization };
  }
  // Not among the five lowest: it works if all machines of its recipe are in the group and the lowest of them works; its
  // utilization is at least the highest of the listed lowest ones.
  const group = groups.find((item) => item.machine === machine.prototypeId && item.recipe === machine.recipeId);
  const count = blueprint.entities.filter((entity) => entity.prototypeId === machine.prototypeId && entity.recipeId === machine.recipeId).length;
  const lowest = asArray<{ utilization: number }>(group?.laggards).reduce((low, { utilization }) => Math.min(low, utilization), Infinity);
  const highest = asArray<{ utilization: number }>(group?.laggards).reduce((high, { utilization }) => Math.max(high, utilization), -Infinity);
  if (group && group.count === count && lowest > 0 && lowest !== Infinity) return { status: 'working', utilization: highest, atLeast: true };
  return { status: group ? `not proven (group of ${group.count} of ${count}, lowest ${lowest})` : 'not proven (no group)' };
}

// ---- Set plan ----

export interface P1cPlan {
  matrix: CampaignMatrix;
  predictions: P1cPredictions;
  /** Dry run summary: checks and counts. */
  checks: string[];
  info: string[];
  estimates: Array<{ id: string; windows: number; worstWindows: number; entities: number; wallSeconds: number }>;
}

const verdictOf = (flags: number): Verdict => (flags ? 'FAIL' : 'pass');

/** Set P1-c: matrix, predictions and dry run checks (no game). */
export async function p1cPlan(catalog: IGameDataCatalog, log: (line: string) => void = () => undefined): Promise<P1cPlan> {
  const base = await campaignMatrix(catalog);
  const byId = new Map(base.runs.map((run) => [run.id, run]));
  const units = new Map(library().map((unit) => [unit.id, unit]));
  const checks: string[] = [...base.problems.map((problem) => `step 5: ${problem}`)];
  const info: string[] = [];
  const lone = new Map<string, LoneUnit>();
  const loneOf = async (unit: string) => {
    if (!lone.has(unit)) lone.set(unit, await loneUnit(units.get(unit)!, base, catalog));
    return lone.get(unit)!;
  };
  for (const unit of units.keys()) if ([...V2_STACKS.flat()].some((id) => byId.get(id)?.label.includes(unit))) await loneOf(unit);
  const loneSha = () => new Map([...lone].map(([unit, { sha }]) => [unit, sha]));

  // Shift with which every copy stands no higher than −⌊workshop H/2⌋.
  const shiftFor = async (draft: CampaignRun) => {
    const built = await buildRun({ ...draft, sha256: '' }, catalog);
    const strips = stripsOf(analysisBlueprint(built, undefined), built.groupOfBlock);
    let shift = 0;
    for (const strip of strips) {
      const own = await loneOf(built.units[strip.copy]!.id);
      shift = Math.max(shift, strip.top - Math.floor(built.blueprint.height / 2) + Math.floor(own.height / 2));
    }
    return shift;
  };
  const withShift = (run: CampaignRun, shift: number, id: string, why: string): CampaignRun =>
    ({ ...run, id, ...(shift ? { edit: { shift } } : {}), expect: { kind: 'clean', why } });

  interface Entry { inspected: Inspected; prediction: Omit<RunPrediction, 'offset' | 'warmupTicks' | 'maxWarmupTicks' | 'measureTicks' | 'maxWindows' | 'minWindows' | 'S' | 'copies'>; control?: ControlSpec; base?: string }
  const entries: Entry[] = [];
  const add = async (draft: CampaignRun, prediction: Entry['prediction'], control?: ControlSpec, base?: string) => {
    const inspected = await inspect(draft, catalog, loneSha());
    entries.push({ inspected, prediction, ...(control && { control }), ...(base && { base }) });
    checks.push(...inspected.run.problems.map((problem) => `${draft.id}: ${problem}`));
    log(`${draft.id}: ${inspected.run.problems.length ? inspected.run.problems.join(' | ') : 'ok'}`);
    return inspected;
  };

  // V2.
  const hostShift = new Map<string, number>();
  for (const pair of V2_STACKS) {
    for (const [index, id] of pair.entries()) {
      const run = byId.get(id);
      if (!run) { checks.push(`V2: no step-5 run ${id}`); continue; }
      const shift = await shiftFor(run);
      hostShift.set(id, shift);
      await add(withShift(run, shift, v2Id(id, shift), `V2 homogeneous seam, ${index ? 'high' : 'low'} end of the load range; every copy top at most -floor(H/2) of its unit (shift ${shift})`),
        { id: v2Id(id, shift), group: 'V2', role: 'clean', gating: true, why: `V2 ${index ? 'high' : 'low'} end: ${id}, shift ${shift}`, Pd: 'pass', Sgame: { networks: 1, unpowered: 0, S4game: 'pass' } }, undefined, id);
    }
  }

  // V3: the first stack of each mixed seam type.
  const seams = new Set<string>();
  for (const run of base.runs.filter(({ targets }) => targets.length > 1)) {
    const built = await buildRun(run, catalog);
    const strips = stripsOf(analysisBlueprint(built, undefined), built.groupOfBlock);
    const fresh = strips.slice(1).map((strip, index) => [built.units[strips[index]!.copy]!.id, built.units[strip.copy]!.id, strip.top - strips[index]!.bottom] as const)
      .filter(([upper, lower]) => upper !== lower).map(([upper, lower, gap]) => `${short(upper)}/${short(lower)} g${gap}`).filter((seam) => !seams.has(seam));
    if (!fresh.length) continue;
    for (const seam of fresh) seams.add(seam);
    for (const unit of built.units) await loneOf(unit.id);
    const shift = await shiftFor(run);
    await add(withShift(run, shift, v3Id(run.id, shift), `V3 mixed seam (${fresh.join(', ')}), diagnostics only; admission stays exact SHA (owner Q7)`),
      { id: v3Id(run.id, shift), group: 'V3', role: 'clean', gating: true, why: `V3 mixed seams ${fresh.join(', ')}: ${run.id}, shift ${shift}`, Pd: 'pass', Sgame: { networks: 1, unpowered: 0, S4game: 'pass' } }, undefined, run.id);
  }
  info.push(`V3 mixed seam types: ${seams.size} (${[...seams].join('; ')})`);

  // V4.
  const chemical = await loneOf(CHEMICAL);
  for (const shift of V4_SHIFTS) {
    const id = `p1c-v4-chemical-${V4_LEVEL.toFixed(6)}-s${shift}`;
    await add({ ...loneDraft(chemical.unit, V4_LEVEL, chemical.packed, id), ...(shift ? { edit: { shift } } : {}), expect: { kind: 'clean', why: 'V4 position diagnostic' } },
      { id, group: 'V4', role: 'diagnostic', gating: false, why: `V4 position diagnostic: chemical alone at ${V4_LEVEL}, shift ${shift} (two tops 32 apart); recorded only`, Pd: 'report', Sgame: { networks: 1, unpowered: 0, S4game: 'report' } });
  }

  // V5.
  for (const control of CONTROLS) {
    let host: CampaignRun;
    let shift: number;
    if (control.host === 'natural') {
      const chemicalUnit = units.get(CHEMICAL)!;
      const draft: CampaignRun = {
        id: control.id, label: shapeLabel(NATURAL.map(({ unit }) => units.get(unit)!)), packed: true, sha256: '', width: 0, height: 0, entities: 0, fluids: true, problems: [], stack: NATURAL,
        intent: { layoutMode: withRate(chemicalUnit, 1).layoutMode, options: withRate(chemicalUnit, 1).options, targets: NATURAL.map(({ unit, level }) => ({ itemId: units.get(unit)!.product, ratePerSecond: level * units.get(unit)!.rate })) },
        targets: NATURAL.map(({ unit, level }): [string, number] => [units.get(unit)!.product, level * units.get(unit)!.rate])
      };
      for (const { unit } of NATURAL) await loneOf(unit);
      shift = await shiftFor(draft);
      host = draft;
    } else {
      const known = byId.get(control.host);
      if (!known || !hostShift.has(control.host)) { checks.push(`${control.id}: host ${control.host} is not a V2 run`); continue; }
      host = known;
      shift = hostShift.get(control.host)!;
    }
    let edit: RunEdit | undefined;
    if (control.edit) {
      try {
        const plain = await buildRun({ ...host, sha256: '' }, catalog);
        edit = { ...control.edit(plain.blueprint, catalog), ...(shift && { shift }) };
      } catch (error) {
        checks.push(`${control.id}: ${String(error)}`);
        continue;
      }
    } else if (shift) edit = { shift };
    const coupled = (id: string, own: RunEdit | undefined, role: Role, why: string): CampaignRun => ({
      ...host, id, ...(own && { edit: own }), ...(control.supply && role === 'control' && { supply: control.supply }),
      expect: { kind: role === 'control' ? 'coupled' : 'clean', why, ...(role === 'control' && { size: control.size }) }
    });
    await add(coupled(control.id, edit, 'control', control.why), { id: control.id, group: 'V5', role: 'control', gating: true, name: control.name, why: control.why, size: control.size, Pd: control.Pd, Sgame: { networks: 1, unpowered: 0, S4game: control.S4game } }, control, control.host === 'natural' ? undefined : control.host);
    if (control.twin && edit) {
      const twin = control.twin.make(edit);
      await add(coupled(control.twin.id, twin, 'passive', control.twin.why), { id: control.twin.id, group: 'V5', role: 'passive', gating: true, name: `${control.name} twin`, why: control.twin.why, twinOf: control.id, Pd: 'pass', Sgame: { networks: 1, unpowered: 0, S4game: 'pass' } }, control, control.host);
    }
  }

  // Added entities only: each control and twin against the host with the same shift.
  for (const { inspected: { run } } of entries.filter(({ prediction }) => prediction.role === 'control' || prediction.role === 'passive')) {
    if (!run.edit?.add?.length) continue;
    try {
      const host = await buildRun({ ...run, sha256: '', edit: run.edit.shift ? { shift: run.edit.shift } : undefined }, catalog);
      const edited = await buildRun({ ...run, sha256: '' }, catalog);
      assertAdditionsOnly(withoutMarker(host.blueprint, host.marker), withoutMarker(edited.blueprint, edited.marker), catalog);
      info.push(`${run.id}: additions only (${run.edit.add.length} entities, ${run.edit.wires?.length ?? 0} circuit wires, ${run.edit.copper?.length ?? 0} copper wires)`);
    } catch (error) {
      checks.push(`${run.id}: not additions only: ${String(error)}`);
    }
  }

  // References: a single workshop at the place of each stack copy, if the copy bytes and column match a single workshop.
  interface RefNeed { unit: string; level: number; level12: string; sha: string; absX: number; absY: number; serves: string[]; measure: number }
  const needs = new Map<string, RefNeed>();
  for (const { inspected, prediction } of entries) {
    if (inspected.places.length < 2) continue;
    const built = await buildRun({ ...inspected.run, sha256: '' }, catalog);
    for (const place of inspected.places) {
      const own = await loneOf(place.unit);
      const offsetX = expectedOffset(own.width, own.height).x + own.minTx;
      if (own.sha !== place.sha || offsetX !== place.absX) {
        if (prediction.group === 'V2' || (prediction.group === 'V5' && prediction.id !== 'p1c-c4a-contact-chemical-over-ac')) checks.push(`${prediction.id}#${place.copy}: no lone reference possible (${own.sha !== place.sha ? 'entities differ from the unit alone' : `column ${place.absX} instead of ${offsetX}`})`);
        continue;
      }
      if (place.level === level12(EXCLUDED_CHEMICAL_LEVEL) && place.unit === CHEMICAL) checks.push(`${prediction.id}#${place.copy}: chemical copy at the excluded level 0.75025`);
      const key = placeKey(place);
      const need = needs.get(key) ?? { unit: place.unit, level: built.levels[place.copy]!, level12: place.level, sha: place.sha, absX: place.absX, absY: place.absY, serves: [], measure: 0 };
      need.serves.push(`${prediction.id}#${place.copy}`);
      need.measure = Math.max(need.measure, inspected.measureTicks);
      needs.set(key, need);
    }
  }
  const references: P1cPredictions['references'] = [];
  for (const [key, need] of [...needs].sort(([a], [b]) => a.localeCompare(b))) {
    const own = await loneOf(need.unit);
    const shift = -Math.floor(own.height / 2) - need.absY;
    const id = `p1c-ref-${short(need.unit)}-${need.level.toFixed(6)}-x${need.absX}y${need.absY}`;
    if (shift < 0) { checks.push(`${id}: copy top ${need.absY} lies above -floor(H/2) = ${-Math.floor(own.height / 2)}`); continue; }
    const draft: CampaignRun = { ...loneDraft(own.unit, need.level, own.packed, id), ...(shift ? { edit: { shift } } : {}), expect: { kind: 'clean', why: `E reference for ${need.serves.join(', ')}` } };
    const first = await inspect({ ...draft, warmupTicks: REFERENCE_WARMUP_TICKS }, catalog, loneSha());
    const extra = Math.max(0, need.measure - first.measureTicks);
    const warmupTicks = REFERENCE_WARMUP_TICKS + extra;
    const inspected = extra ? await inspect({ ...draft, warmupTicks }, catalog, loneSha()) : first;
    if (placeKey(inspected.places[0]!) !== key) checks.push(`${id}: predicted place ${placeKey(inspected.places[0]!)} instead of ${key}`);
    entries.push({ inspected, prediction: { id, group: 'ref', role: 'reference', gating: true, why: `E reference at (${need.absX}, ${need.absY}), level ${need.level12}, warm-up ${warmupTicks / WINDOW_TICKS} windows${extra ? ` (240 + ${extra / WINDOW_TICKS} to cover the longest measurement it serves)` : ''}`, Pd: REFERENCE_P === 'gate' ? 'pass' : 'report', ...(REFERENCE_P === 'report' && { integrity: 'pass' as const }), Sgame: { networks: 1, unpowered: 0, S4game: 'pass' } } });
    checks.push(...inspected.run.problems.map((problem) => `${id}: ${problem}`));
    references.push({ id, key, serves: need.serves });
    log(`${id}: ${inspected.run.problems.length ? inspected.run.problems.join(' | ') : 'ok'}`);
  }

  // Windows of each run from the stand job.
  const windowsOf = ({ inspected }: Entry) => ({
    min: (inspected.warmupTicks + inspected.measureTicks) / WINDOW_TICKS, max: (inspected.maxWarmupTicks + inspected.measureTicks) / WINDOW_TICKS
  });
  // Reference pool: clean runs without added entities and with full supply.
  const pool = entries.filter(({ inspected: { run }, prediction }) => ['clean', 'reference', 'diagnostic'].includes(prediction.role) && !run.edit?.add?.length && !run.supply);
  const sideOf = (entry: Entry, place: CopyPlace, side: 'above' | 'below') => {
    const candidates = pool.filter((other) => other !== entry).flatMap((other) => other.inspected.places.filter((item) => placeKey(item) === placeKey(place)).map((item) => ({ other, item })));
    if (!candidates.length) return { reason: 'none', refs: [] as string[] };
    const open = candidates.filter(({ item }) => item[side] === null);
    if (!open.length) return { reason: 'neighbour', refs: [] };
    const full = open.filter(({ other }) => windowsOf(other).min >= windowsOf(entry).max);
    if (!full.length) return { reason: 'short', refs: [] };
    // A starved copy has reduced input ports by construction: only places and port resources are compared for it.
    const portKey = (port: string) => (entry.inspected.run.supply ? port.split('@')[0]! : port);
    const portsDiffer = full.filter(({ item }) => item.ports.map(portKey).join() !== place.ports.map(portKey).join());
    if (portsDiffer.length) checks.push(`${entry.prediction.id}#${place.copy}: reference ${portsDiffer[0]!.other.prediction.id} has other ports (${place.ports.join(' ')} vs ${portsDiffer[0]!.item.ports.join(' ')})`);
    return { reason: '', refs: full.map(({ other }) => other.prediction.id) };
  };

  // S4-game is judged only when each copy has a single pool workshop at the same place or level (as in the judge).
  const loneKeys = new Set(pool.filter(({ inspected }) => inspected.places.length === 1).flatMap(({ inspected: { places: [place] } }) => [placeKey(place!), `${place!.unit}|${place!.level}|${place!.sha}`]));
  const s4Judgeable = ({ inspected }: Entry) => inspected.places.every((place) => loneKeys.has(placeKey(place)) || loneKeys.has(`${place.unit}|${place.level}|${place.sha}`));

  // Predictions.
  const runs: RunPrediction[] = [];
  for (const entry of entries) {
    const { inspected, prediction, control } = entry;
    const { structure, places } = inspected;
    const windows = windowsOf(entry);
    const multi = places.length > 1;
    // Link copies are those the S2 link touches (the gap is not a copy); without an S2 link (starved copy) — the copy with
    // the mandatory FAIL itself. E FAIL on a copy outside the link is not allowed.
    const linked = new Set(structure.s2.flatMap(({ from, to }) => [from, to]).filter((copy) => copy >= 0));
    if (control && !linked.size) for (const copy of [...control.requiredFail, ...(control.requireAny ?? [])]) linked.add(copy);
    const copies: CopyPrediction[] = places.map((place) => {
      const sides = (['above', 'below'] as const).filter((side) => place[side] !== null);
      const judged = sides.map((side) => ({ side, ...sideOf(entry, place, side) }));
      const proven = judged.every(({ refs }) => refs.length > 0);
      const reason = judged.filter(({ reason: text }) => text).map(({ side, reason: text }) => `${side}: ${text}`).join('; ');
      let E: EVerdict = !multi ? 'n/a' : proven ? 'PASS' : 'NOT PROVEN';
      let P: Verdict = prediction.role === 'diagnostic' || (prediction.role === 'reference' && REFERENCE_P === 'report') ? 'report' : 'pass';
      if (control && prediction.role === 'control') {
        P = control.P[place.copy] ?? 'pass';
        if (control.requiredFail.includes(place.copy)) {
          E = 'FAIL';
          if (!proven) checks.push(`${prediction.id}#${place.copy}: required E FAIL has no valid reference (${reason})`);
        } else if (control.requireAny?.includes(place.copy)) E = 'any';
        else if (control.ePass?.includes(place.copy)) E = 'PASS';
        else if (linked.has(place.copy)) E = 'any';
        if ((E === 'PASS') && !proven) checks.push(`${prediction.id}#${place.copy}: predicted E PASS has no valid reference (${reason})`);
      } else if (multi && !proven && (prediction.group === 'V2' || prediction.role === 'passive')) checks.push(`${prediction.id}#${place.copy}: E has no valid reference (${reason})`);
      const s4b = structure.s4b.find(({ copy }) => copy === place.copy);
      return {
        copy: place.copy, unit: place.unit, level: place.level, key: placeKey(place), absX: place.absX, absY: place.absY, sha: place.sha, above: place.above, below: place.below,
        E, ...(E === 'NOT PROVEN' && { eReason: reason }), P, S4b: s4b?.same === false ? 'FAIL' : 'pass',
        ...(multi && { references: Object.fromEntries(judged.map(({ side, refs }) => [side, refs])) })
      };
    });
    if (control?.requireAny && prediction.role === 'control' && !control.requireAny.some((copy) => copies.find((item) => item.copy === copy)?.references && Object.values(copies.find((item) => item.copy === copy)!.references!).every((refs) => refs.length))) {
      checks.push(`${prediction.id}: no copy of ${control.requireAny.join(', ')} has a valid reference, so the required E FAIL cannot be shown`);
    }
    const kinds = [...new Set(structure.s2.map(({ kind }) => kind))].sort();
    const S = { S1: verdictOf(structure.s1.length), S2: verdictOf(structure.s2.length), S4a: verdictOf(structure.s4a.length), kinds };
    if (prediction.role === 'passive') Object.assign(S, { S1: 'report', S2: 'report', S4a: 'report' });
    if (['clean', 'reference', 'diagnostic'].includes(prediction.role) && (structure.s1.length || structure.s2.length || structure.s4a.length)) {
      checks.push(`${prediction.id}: S flags a generator blueprint: ${[...structure.s1, ...structure.s2.map(({ kind, text }) => `${kind}: ${text}`), ...structure.s4a].slice(0, 3).join('; ')}`);
    }
    if (control?.link && prediction.role === 'control' && !(kinds as string[]).includes(control.link)) checks.push(`${prediction.id}: S2 does not see the ${control.link} link (${kinds.join(', ') || 'nothing'})`);
    if (prediction.group === 'V2' && copies.some(({ S4b }) => S4b === 'FAIL')) checks.push(`${prediction.id}: a V2 copy differs from its unit alone`);
    // Where S4-game is not judged, only a record is predicted; a predicted FAIL must be judged.
    const judgeable = s4Judgeable(entry);
    if (!judgeable && prediction.Sgame.S4game === 'FAIL') checks.push(`${prediction.id}: S4-game FAIL is predicted, but a copy has no unit alone at its level`);
    const Sgame = { ...prediction.Sgame, S4game: !judgeable && prediction.Sgame.S4game === 'pass' ? 'report' as const : prediction.Sgame.S4game };
    runs.push({
      ...prediction, Sgame, ...(control && prediction.role === 'control' && control.requireAny && { requireAnyEFail: control.requireAny }),
      offset: inspected.run.offset!, warmupTicks: inspected.warmupTicks, maxWarmupTicks: inspected.maxWarmupTicks, measureTicks: inspected.measureTicks,
      maxWindows: windows.max, minWindows: windows.min, S, copies
    });
  }

  // Liveness: the control's source and receiver work at this level in the recorded run.
  for (const control of CONTROLS) {
    const run = runs.find(({ id }) => id === control.id);
    if (!run) continue;
    const directory = path.join(workRoot, control.liveness.set);
    const resultFile = path.join(directory, 'runs', runDir(control.liveness.stored), 'script-output', 'fbs-ingame-verify', 'result.json');
    const matrixRun = (JSON.parse(readFileSync(path.join(directory, 'matrix.json'), 'utf8')) as CampaignMatrix).runs.find(({ id }) => id === control.liveness.stored);
    if (!existsSync(resultFile) || !matrixRun) { if (control.liveness.machines.length) checks.push(`${control.id}: no stored run ${control.liveness.stored} for the liveness check`); continue; }
    const game = JSON.parse(readFileSync(resultFile, 'utf8')) as GameResult;
    const storedBuilt = await buildRun(matrixRun, catalog);
    const stored = storedBuilt.blueprint;
    const strips = stripsOf(analysisBlueprint(storedBuilt, matrixRun.edit), storedBuilt.groupOfBlock);
    run.liveness = control.liveness.machines.map((at) => {
      const machine = stored.entities.find(({ tx, ty }) => tx === at[0] && ty === at[1]);
      const verdict = machineWorking(game, stored, at);
      if (verdict.status !== 'working') checks.push(`${control.id}: liveness: ${machine?.prototypeId ?? '?'}@${at.join(',')} ${verdict.status} in ${control.liveness.stored}`);
      else if (control.liveness.minUtilization !== undefined && !((verdict.utilization ?? 0) >= control.liveness.minUtilization)) {
        checks.push(`${control.id}: liveness: ${machine?.prototypeId ?? '?'}@${at.join(',')} works at ${verdict.utilization}, below ${control.liveness.minUtilization} (input-limited)`);
      }
      return { stored: control.liveness.stored, machine: `${machine?.prototypeId ?? '?'} ${machine?.recipeId ?? ''}`.trim(), at, copy: copyAtRow(strips, at[1]), ...verdict };
    });
  }
  // Steel ×2 at the largest load: furnace (24,7), which got no ore at the smallest (k2), works there.
  {
    const id = 'production-pack-red-compact--steel-plate_x2-max-5.95238';
    const file = path.join(workRoot, 'campaign', 'runs', runDir(id), 'script-output', 'fbs-ingame-verify', 'result.json');
    const stored = byId.get(id);
    if (stored && existsSync(file)) info.push(`V2 steel x2 at max: furnace (24,7) ${JSON.stringify(machineWorking(JSON.parse(readFileSync(file, 'utf8')) as GameResult, (await buildRun(stored, catalog)).blueprint, [24, 7]))} in the step-5 run`);
  }

  // Time estimate: stack warm-up as in the campaign run on the same bytes without shift, reference exactly as set.
  const step5 = latestLines(path.join(workRoot, 'campaign'));
  const estimates = entries.map((entry) => {
    const { min, max } = windowsOf(entry);
    const known = entry.base ? step5.get(entry.base)?.warmupSeconds : undefined;
    const windows = known === undefined ? min : Math.min(max, Math.max(min, known / 30 + entry.inspected.measureTicks / WINDOW_TICKS));
    return { id: entry.prediction.id, windows, worstWindows: max, entities: entry.inspected.run.entities };
  });
  const model = wallModel();
  const wall = new Map(estimates.map((estimate) => [estimate.id, model(estimate.windows, estimate.entities)]));
  // Longest runs first: the stand queue takes them in matrix order.
  const ordered = [...entries].sort((a, b) => wall.get(b.prediction.id)! - wall.get(a.prediction.id)! || a.prediction.id.localeCompare(b.prediction.id));
  const matrix: CampaignMatrix = { shapes: [], runs: ordered.map(({ inspected }) => inspected.run), problems: ordered.flatMap(({ inspected: { run } }) => run.problems.map((problem) => `${run.id}: ${problem}`)) };
  const predictions: P1cPredictions = {
    set: P1C_SET, criterion: 'copy independence, fixed before the measurements', stand: standHash(),
    matrixSha256: sha256(matrixText(matrix)), windowTicks: WINDOW_TICKS, sampleTicks: SAMPLE_TICKS, referenceWarmupTicks: REFERENCE_WARMUP_TICKS, referenceP: REFERENCE_P, game: { ...GAME }, runs, references,
    notes: PREDICTION_NOTES
  };
  return { matrix, predictions, checks, info, estimates: estimates.map((estimate) => ({ ...estimate, wallSeconds: wall.get(estimate.id)! })) };
}

/**
 * Run time model from the P1b log (82 runs, 6 in parallel): seconds = a·windows + b·windows·entities + c, least squares.
 * Only an estimate for the report and queue order.
 */
export function wallModel(): (windows: number, entities: number) => number {
  const rows = [...latestLines(path.join(workRoot, 'p1b')).values()].filter(({ warmupSeconds, measureSeconds }) => warmupSeconds !== undefined && measureSeconds !== undefined)
    .map((line) => ({ x: [(line.warmupSeconds! + line.measureSeconds!) / 30, ((line.warmupSeconds! + line.measureSeconds!) / 30) * line.entities, 1], y: line.wallSeconds }));
  if (rows.length < 3) return (windows) => windows;
  const a = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const b = [0, 0, 0];
  for (const { x, y } of rows) for (let i = 0; i < 3; i++) { b[i]! += x[i]! * y; for (let j = 0; j < 3; j++) a[i]![j]! += x[i]! * x[j]!; }
  for (let i = 0; i < 3; i++) for (let k = i + 1; k < 3; k++) { const f = a[k]![i]! / a[i]![i]!; for (let j = i; j < 3; j++) a[k]![j]! -= f * a[i]![j]!; b[k]! -= f * b[i]!; }
  const c = [0, 0, 0];
  for (let i = 2; i >= 0; i--) c[i] = (b[i]! - [0, 1, 2].filter((j) => j > i).reduce((total, j) => total + a[i]![j]! * c[j]!, 0)) / a[i]![i]!;
  return (windows, entities) => c[0]! * windows + c[1]! * windows * entities + c[2]!;
}

/** Longest queue path with `jobs` stands in parallel if runs are taken in order (seconds). */
export function makespan(durations: readonly number[], jobs: number): number {
  const free = Array<number>(jobs).fill(0);
  for (const duration of durations) {
    const index = free.indexOf(Math.min(...free));
    free[index]! += duration;
  }
  return Math.max(...free);
}

/** What is written with the predictions: the rules by which the judge compares them. */
export const PREDICTION_NOTES = [
  'E: PASS = identical to every valid reference in every window from game window 0 to the end of the subject, every port, every item and fluid (|a - b| < 0.01); FAIL = some valid reference differs (first window reported); NOT PROVEN (none | neighbour | short). A copy verdict joins its seam sides: FAIL if any side fails, PASS if every side passes.',
  'Valid reference: a copy of another clean p1c run with no added entities and every copy fed at plan, the same stand hash, game version, window and sample ticks and planned supply, the same key, no neighbour on the tested side and at least as many windows as the subject.',
  '"any" is not predicted: the other copy adjacent to a link, C4a/C4b copies outside requireAnyEFail, P of C4b (stored k3 was not settled) and S4-game of controls whose link changes which machines run (C6 is FAIL by design, C7a pass). requireAnyEFail: at least one of these copies must be E FAIL.',
  'S4-game (secondary): every machine+recipe group of a run has the count, count-weighted mean speed and productivity of the groups of the units alone at the same place (else the same plan level and the same copy bytes) in this set. A run with a copy that has no such unit alone is predicted "report"; anywhere else an unjudged group is a mismatch.',
  'References: P and P-d are gated or only recorded according to referenceP (REFERENCE_P in p1c.ts: report). With report, only output shortfall and settling are recorded; integrity (build, import, modules, power, ports, foreign items, any other stand failure) is predicted pass and stops the campaign, as do raw data and S-game. Stacks keep their P rules. E failures on a copy outside the copies the S2 link touches are never allowed: such copies are predicted PASS.',
  'The judge recomputes this file from the frozen matrix and stored data and requires it byte for byte; it pins the game version and build (factorio-current.log), requires every predicted copy and an output port per copy, and lists runs with several journal attempts.',
  'Passive twins: S is reported only (owner Q8); E PASS on every copy and P pass are predicted.',
  'V4 runs are recorded only. V3 keeps exact-SHA admission (owner Q7) but its predictions gate the campaign like any clean run.',
  'S counts as a structural detection but never compensates an unmet E prediction (owner Q1); a control whose required copy is E PASS or NOT PROVEN is MISSED (owner Q2).'
];

/** Matrix text as `runCampaign` writes `matrix.json`, and its SHA-256. */
export const matrixText = (matrix: CampaignMatrix) => `${JSON.stringify(matrix, null, 1)}\n`;

export function formatP1c({ runs, problems }: CampaignMatrix): string {
  return [
    '| run | expect | shift | warm-up, windows | world offset | WxH/entities | sha256 | why |', '|---|---|---:|---:|---|---|---|---|',
    ...runs.map((run) => `| ${run.id} | ${run.expect?.kind} | ${run.edit?.shift ?? 0} | ${run.warmupTicks ? run.warmupTicks / WINDOW_TICKS : '-'} | ${run.offset ? `${run.offset.x},${run.offset.y}` : '-'} | ${run.width}x${run.height}/${run.entities} | ${run.sha256.slice(0, 12)} | ${run.expect?.why ?? ''}${run.expect?.size ? ` — ${run.expect.size}` : ''} |`),
    '', `${runs.length} runs; ${problems.length} problems`, ...problems.map((problem) => `! ${problem}`)
  ].join('\n');
}

/** The set's `results.jsonl` as read: the last line of each run. */
export function latestLines(directory: string) {
  const file = path.join(directory, 'results.jsonl');
  return new Map(parseResults(existsSync(file) ? readFileSync(file, 'utf8') : '').map((line) => [line.id, line]));
}

/** Checks that `jobFor` reproduces the `job.lua` the stand wrote for a saved run (same path as `verifyInGame`). */
export async function jobReplicaHolds(catalog: IGameDataCatalog, set = 'p1b'): Promise<string> {
  const directory = path.join(workRoot, set);
  const matrix = JSON.parse(readFileSync(path.join(directory, 'matrix.json'), 'utf8')) as CampaignMatrix;
  const picks = [matrix.runs.find(({ edit, warmupTicks }) => edit?.shift && warmupTicks), matrix.runs.find(({ fluids, warmupTicks }) => fluids && !warmupTicks)].filter((run): run is CampaignRun => !!run);
  const problems: string[] = [];
  for (const run of picks) {
    const file = path.join(directory, 'runs', runDir(run.id), 'scenarios', 'fbs-ingame-verify', 'job.lua');
    if (!existsSync(file)) { problems.push(`${run.id}: no stored job.lua`); continue; }
    const built = await buildRun(run, catalog);
    const text = jobToLuaModule(jobFor(built.blueprint, catalog, run.warmupTicks ?? DEFAULT_WARMUP_TICKS));
    if (text.replace(/\r\n/g, '\n') !== readFileSync(file, 'utf8').replace(/\r\n/g, '\n')) problems.push(`${run.id}: job.lua differs from the replica`);
    const job = parseLuaModule(readFileSync(file, 'utf8')) as VerifyJob;
    if (sha256(job.exportString) !== run.sha256) problems.push(`${run.id}: stored job.lua holds other bytes`);
  }
  return problems.length ? problems.join('; ') : `job.ts replica matches the stored job.lua of ${picks.map(({ id }) => id).join(' and ')}`;
}

// ---- Dry run ----

const PARALLEL_JOBS = 6;

/**
 * `p1c --dry yes`: builds the set, checks everything possible without the game (stand jobs, shift and place of every
 * copy and reference, a reference for every predicted E, added entities only, S on every blueprint, control liveness
 * from recorded runs, reproduction of `job.lua`), and compares the predictions with `sets/p1c-predictions.json`.
 * `write` — rewrite the file.
 */
export async function runP1cDry(catalog: IGameDataCatalog, options: { write: boolean }, log: (line: string) => void = () => undefined): Promise<{ ok: boolean; text: string; plan: P1cPlan }> {
  const plan = await p1cPlan(catalog, log);
  const { matrix, predictions, checks, info, estimates } = plan;
  const replica = await jobReplicaHolds(catalog);
  if (!replica.startsWith('job.ts replica matches')) checks.push(replica);
  const text = `${JSON.stringify(predictions, null, 1)}\n`;
  let file = 'unchanged';
  if (options.write) {
    mkdirSync(path.dirname(PREDICTIONS_FILE), { recursive: true });
    writeFileSync(PREDICTIONS_FILE, text);
    file = 'written';
  } else if (!existsSync(PREDICTIONS_FILE)) checks.push(`${PREDICTIONS_FILE} does not exist (run with --write yes)`);
  else if (readFileSync(PREDICTIONS_FILE, 'utf8').replace(/\r\n/g, '\n') !== text) checks.push(`${PREDICTIONS_FILE} differs from the predictions of this matrix`);
  const by = (role: Role) => predictions.runs.filter((run) => run.role === role).length;
  const walls = matrix.runs.map(({ id }) => estimates.find((estimate) => estimate.id === id)!.wallSeconds);
  const worst = matrix.runs.map(({ id }) => { const estimate = estimates.find((item) => item.id === id)!; return wallModel()(estimate.worstWindows, estimate.entities); });
  const minutes = (seconds: number) => `${(seconds / 60).toFixed(0)} min`;
  const lines = [
    ...info, '',
    `runs: ${matrix.runs.length} (V2 ${predictions.runs.filter(({ group }) => group === 'V2').length}, V3 ${predictions.runs.filter(({ group }) => group === 'V3').length}, V4 ${predictions.runs.filter(({ group }) => group === 'V4').length}, `
      + `controls ${by('control')}, passive twins ${by('passive')}, references ${by('reference')})`,
    `references: ${predictions.references.length}, warm-up ${[...new Set(predictions.runs.filter(({ role }) => role === 'reference').map(({ warmupTicks }) => warmupTicks / WINDOW_TICKS))].sort((a, b) => a - b).join('/')} windows; `
      + `predicted E: ${['PASS', 'FAIL', 'NOT PROVEN', 'any'].map((verdict) => `${predictions.runs.flatMap(({ copies }) => copies).filter(({ E }) => E === verdict).length} ${verdict}`).join(', ')}`,
    `game windows: ${estimates.reduce((total, { windows }) => total + windows, 0)} expected, ${estimates.reduce((total, { worstWindows }) => total + worstWindows, 0)} at most`,
    `estimated wall time at ${PARALLEL_JOBS} jobs (p1b timings: 82 runs, ~27 min): ${minutes(makespan(walls, PARALLEL_JOBS))} expected (sum ${minutes(walls.reduce((total, value) => total + value, 0))}), `
      + `${minutes(makespan(worst, PARALLEL_JOBS))} if every run warms up to 240 windows; longest run ${minutes(Math.max(...walls))}`,
    `matrix sha256 ${predictions.matrixSha256}; stand ${predictions.stand}; predictions file ${file}`,
    replica, '',
    ...(checks.length ? checks.map((check) => `! ${check}`) : ['dry run: every check holds'])
  ];
  return { ok: !checks.length, text: lines.join('\n'), plan };
}
