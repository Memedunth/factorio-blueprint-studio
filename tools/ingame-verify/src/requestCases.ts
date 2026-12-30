import type { ProductionIntent } from '@fbs/ir';

/**
 * Requests and verdicts of `npm run verify:requests` (`requests.ts`): parsing the request file and the verdict rule,
 * without the game and engine.
 */

export interface RequestShort {
  item: string;
  ratePerSecond: number;
  layout?: string;
  belt?: string;
  /** Machine IDs; each replaces the default machine of its group, like the choice in the site's advanced mode. */
  machines?: string[];
  modules?: string;
  beaconDensity?: number | 'auto';
  profile?: string;
  /** Imported items (Space Age only). */
  supplied?: string[];
}

export interface StandRequest {
  id: string;
  gameVersion: 'vanilla' | 'space-age';
  surface?: string;
  intent: ProductionIntent | RequestShort;
  /** Vanilla planner (`linear`, as on the site, or `highs`); Space Age always plans with HiGHS. */
  planner?: 'linear' | 'highs';
  /** Until this second a machine that ran out of seed gets it again (`MeasureOptions.reseedSec`). */
  reseedSec?: number;
}

/** A file record: a ready request or an error of this record only; the other requests do not stop because of it. */
export type ParsedRequest = { id: string; request: StandRequest } | { id: string; error: string };

export const SURFACES = ['nauvis', 'vulcanus', 'fulgora', 'gleba', 'aquilo', 'space-platform'];
const LAYOUTS = ['modular', 'compact-factory', 'main-bus'];
const BELTS = ['yellow', 'red', 'blue', 'turbo'];
const REQUEST_KEYS = ['id', 'gameVersion', 'surface', 'intent', 'planner', 'reseedSec'];
const SHORT_KEYS = ['item', 'ratePerSecond', 'layout', 'belt', 'machines', 'modules', 'beaconDensity', 'profile', 'supplied'];

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const isShort = (intent: StandRequest['intent']): intent is RequestShort => 'item' in intent;

function requestError(entry: Record<string, unknown>): string | undefined {
  const { gameVersion, surface, intent, planner, reseedSec } = entry;
  const unknown = Object.keys(entry).filter((key) => !REQUEST_KEYS.includes(key));
  if (unknown.length) return `unknown field ${unknown.join(', ')}`;
  if (gameVersion !== 'vanilla' && gameVersion !== 'space-age') return 'gameVersion must be "vanilla" or "space-age"';
  if (surface !== undefined && (gameVersion === 'vanilla' || !SURFACES.includes(surface as string))) {
    return gameVersion === 'vanilla' ? 'surface is only for space-age' : `surface must be one of ${SURFACES.join(', ')}`;
  }
  if (planner !== undefined && planner !== 'linear' && planner !== 'highs') return 'planner must be "linear" or "highs"';
  if (reseedSec !== undefined && !(Number(reseedSec) > 0)) return 'reseedSec must be a positive number';
  if (!isObject(intent)) return 'intent must be an object';
  if (!('item' in intent)) {
    const targets = Array.isArray(intent.targets) ? intent.targets.length : intent.targetItem;
    return targets && isObject(intent.options) ? undefined : 'intent needs targets and options, or the short form with item';
  }
  const extra = Object.keys(intent).filter((key) => !SHORT_KEYS.includes(key));
  if (extra.length) return `unknown field intent.${extra.join(', ')}`;
  if (typeof intent.item !== 'string' || !intent.item) return 'intent.item must be an item id';
  if (typeof intent.ratePerSecond !== 'number' || !(intent.ratePerSecond > 0) || !Number.isFinite(intent.ratePerSecond)) return 'intent.ratePerSecond must be a positive number';
  if (intent.layout !== undefined && !LAYOUTS.includes(intent.layout as string)) return `intent.layout must be one of ${LAYOUTS.join(', ')}`;
  if (intent.belt !== undefined && !BELTS.includes(intent.belt as string)) return `intent.belt must be one of ${BELTS.join(', ')}`;
  for (const key of ['machines', 'supplied']) {
    const list = intent[key];
    if (list !== undefined && !(Array.isArray(list) && list.every((id) => typeof id === 'string'))) return `intent.${key} must be a list of ids`;
  }
  if (intent.supplied !== undefined && gameVersion === 'vanilla') return 'intent.supplied is only for space-age';
  return undefined;
}

/** Parses the file content. Throws only when it is not a list; a bad record becomes a row with an error. */
export function parseRequests(data: unknown): ParsedRequest[] {
  if (!Array.isArray(data)) throw new Error('the request file must hold a JSON array');
  const seen = new Set<string>();
  return data.map((entry: unknown, index): ParsedRequest => {
    const fallback = `#${index + 1}`;
    if (!isObject(entry)) return { id: fallback, error: 'the entry must be an object' };
    // The ID becomes the run folder name.
    if (typeof entry.id !== 'string' || !/^\w[\w.+-]*$/.test(entry.id)) return { id: fallback, error: 'id must hold only letters, digits, ".", "_", "+" and "-"' };
    const { id } = entry as { id: string };
    if (seen.has(id.toLowerCase())) return { id: `${id}${fallback}`, error: `id ${id} is used twice` };
    seen.add(id.toLowerCase());
    const error = requestError(entry);
    return error ? { id, error } : { id, request: entry as unknown as StandRequest };
  });
}

// ---- Verdict ----

export type Verdict = 'OK' | 'SHORT' | 'DEAD' | 'NOT_BUILT' | 'ERROR' | 'NOT_SETTLED';

/** Output of one resource of a blueprint. */
export interface ProductFlow {
  block: string;
  resource: string;
  planned: number;
  /** Delivered to ports. */
  delivered: number;
  /** Made by machines by game statistics (net output). */
  made?: number;
  fluid: boolean;
  short: boolean;
  /** A port of this resource gave a foreign item. */
  foreign?: readonly string[];
}

export interface Measured {
  /** The game did not place the blueprint as described. */
  buildProblems: readonly string[];
  /** Output the request depends on: targets and what other blocks of the book take. Other outputs are by-products. */
  products: readonly ProductFlow[];
  settled: boolean;
  unsettledReason?: string;
  /** Fluids of offshore pumps: their input takes as much as it wants. */
  pumped?: ReadonlySet<string>;
  /** The run was stopped early: machines stopped (or never started) making some product. */
  stopped?: boolean;
}

/** Output below this share of plan is a dead factory, not a shortfall. */
export const DEAD_SHARE = 0.05;

/**
 * A port gives a fluid only above half of the pipe segment, and at low rates that takes longer than the measurement
 * (`docs/gleba-reference.md`, section 5): what machines made counts along with what was delivered.
 */
export const rateOf = ({ delivered, made, fluid }: Pick<ProductFlow, 'delivered' | 'made' | 'fluid'>): number =>
  (fluid ? Math.max(delivered, made ?? 0) : delivered);

export const deviationOf = (flow: ProductFlow): number => (flow.planned > 0 ? rateOf(flow) / flow.planned - 1 : 0);

export function judge({ buildProblems, products, settled, unsettledReason, stopped, pumped }: Measured, tolerance: number): { verdict: Verdict; reason?: string; worst?: ProductFlow } {
  const worst = products.reduce<ProductFlow | undefined>((low, flow) => (!low || deviationOf(flow) < deviationOf(low) ? flow : low), undefined);
  const say = (verdict: Verdict, reason?: string) => ({ verdict, ...(reason && { reason }), ...(worst && { worst }) });
  if (buildProblems.length) return say('NOT_BUILT', `the game: ${buildProblems.slice(0, 3).join('; ')}`);
  if (!worst) return say('ERROR', 'the blueprint has no output of the target');
  const share = `${worst.resource} of ${worst.block}`;
  if (stopped) return say('DEAD', `stopped early: no product was made for too long (${share})`);
  if (rateOf(worst) < worst.planned * DEAD_SHARE) return say('DEAD', share);
  const isShortFlow = worst.short && deviationOf(worst) < -tolerance;
  if (!settled) {
    // A by-product (Gleba seeds) does not decide: its own output judges the target. Likewise a fluid whose pipes are not yet
    // half full: its rate shows in machine crafts.
    // A pump gives as much fluid as is taken, so a variable take does not decide either.
    const [, kind, side, resource] = /^([\w-]+):(in|out)\|(.+)$/.exec(unsettledReason ?? '') ?? [];
    const decides = products.some((flow) => flow.resource === resource && !(kind === 'zero' && flow.fluid));
    if (isShortFlow || !resource || (side === 'in' ? !pumped?.has(resource) : decides)) return say('NOT_SETTLED', unsettledReason ?? 'flows did not settle');
  }
  if (isShortFlow) return say('SHORT', share);
  const dirty = products.find(({ foreign }) => foreign?.length);
  if (dirty) return say('SHORT', `${dirty.resource} port also gives ${dirty.foreign!.join(', ')}`);
  return say('OK');
}

/** A group of machines of one recipe: planned and actual cycles per second and statuses at the end. */
export interface GroupState {
  block: string;
  recipe: string;
  machine: string;
  count: number;
  planned?: number;
  actual: number;
  status: Readonly<Record<string, number>>;
}

export interface RecipeFlows {
  ingredients: readonly string[];
  results: readonly string[];
}

/**
 * The first starved group: one below plan although no other lagging group makes its ingredients. In a ring where all
 * lag because of each other, the farthest from plan. Status — the most frequent one except `working`.
 */
export function firstStarving(groups: readonly GroupState[], tolerance: number, recipeOf: (id: string) => RecipeFlows | undefined):
  { block: string; recipe: string; machine: string; count: number; share: number; status: string } | undefined {
  const share = ({ planned, actual }: GroupState) => actual / planned!;
  const late = groups.filter((group) => group.planned !== undefined && group.planned > 0 && share(group) < 1 - tolerance);
  const fedByLate = (group: GroupState) => {
    const needs = new Set(recipeOf(group.recipe)?.ingredients);
    return late.some((other) => other !== group && other.block === group.block && recipeOf(other.recipe)?.results.some((id) => needs.has(id)));
  };
  const roots = late.filter((group) => !fedByLate(group));
  const [first] = [...roots.length ? roots : late].sort((a, b) => share(a) - share(b));
  if (!first) return undefined;
  const statuses = Object.entries(first.status).sort(([, a], [, b]) => b - a);
  const status = (statuses.find(([name]) => name !== 'working') ?? statuses[0])?.[0] ?? '?';
  return { block: first.block, recipe: first.recipe, machine: first.machine, count: first.count, share: share(first), status };
}
