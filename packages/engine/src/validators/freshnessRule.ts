import type { IGameDataCatalog, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { validationDomains } from '../assemblers/compactBlueprint.js';
import { defaultFuelItemId } from '../solvers/machineSelection.js';
import { isSpoilageStep } from '../surfaces/spoilage.js';
import { simulateFreshness } from './freshnessSimulation.js';
import type { MachineLog } from './freshnessSimulation.js';

/** How much game time the check lives through: the first half is startup, the second the measurement. */
const SECONDS = 2_400;
/**
 * How long a repeat check of a factory with trouble found runs. While long belts past a consumer are empty, it takes
 * more than planned and takes feed away from its neighbor: in `chemical-science-pack` 0.1/s `biosulfur` revives only
 * after 80 min, and it works in the game too.
 */
const CONFIRM_SECONDS = 7_200;
/** The blueprint description allows repeating the loop seed for the first half hour. */
const RESEED_SECONDS = 1_800;
/** The largest Gleba blueprint from the test stand (`modular-armor`, 6 498 entities) is 14.0 million events. */
const MAX_EVENTS = 16_000_000;
/**
 * A recipe that makes less than a third of plan stops the factory or leaves it far from plan: of 49 such blueprints in
 * the game 48 gave 0-6 % of plan, one 25 %.
 */
const DEAD_SHARE = 1 / 3;
/** A loop with a spoilable catalyst dies when it stands without fuel longer than this share of the catalyst's life: in live factories up to 21 s of 60, in dead ones from 37. */
const LOOP_GAP_SHARE = 1 / 2;

const TPS = 60;

export const freshnessIssueCodes = ['SPOILS_ON_THE_WAY', 'SPOILABLE_SHORTAGE', 'SPOILAGE_CLOGS_MACHINE', 'SPOILABLE_LOOP_STOPS', 'FRESHNESS_NOT_CHECKED'] as const;

/**
 * What the player can do. Changing the rate is only advised as something to try and check again: a higher one does not
 * always help (`copper-plate` works at 0.1/s, not at 0.2/s). A single factory instead of a bus is advised only where it
 * can be assembled: it cannot hold a spoilage step (bacteria to ore; in a composition it is a block without machines).
 * Neither rate nor layout removes rot inside a machine.
 */
const COMPACT_ADVICE = 'Try another rate, the compact factory or another planet: each blueprint is checked again';
const ADVICE = 'Try another rate or another planet: each blueprint is checked again';
const CLOG_ADVICE = 'Make the item on another planet';
const adviceFor = (bp: SpatialBlueprintIR, catalog: IGameDataCatalog) => bp.id === 'main-bus'
  && !validationDomains(bp).some(({ id, production }) => !production?.length || isSpoilageStep(id, catalog)) ? COMPACT_ADVICE : ADVICE;

interface Group { recipeId: string; logs: MachineLog[]; crafts: number; planned: number; waited: Map<string, number> }

/** Whether any machine burns something spoilable: without this the check does not run. */
export function burnsSpoilableFuel(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): boolean {
  if (!catalog.getSpoilage) return false;
  const spoilable = new Map<string, boolean>();
  return bp.entities.some(({ prototypeId, recipeId }) => {
    if (!recipeId) return false;
    let known = spoilable.get(prototypeId);
    if (known === undefined) {
      const machine = catalog.getEntity(prototypeId);
      const fuel = machine.burnerPowerKW === undefined ? undefined : defaultFuelItemId(machine, catalog);
      spoilable.set(prototypeId, known = !!fuel && !!catalog.getSpoilage?.(fuel));
    }
    return known;
  });
}

/**
 * Whether spoilables survive to the consumer: the model lives through the whole blueprint: belts, queues, freshness from
 * ingredient to product, fuel in the slot. The analysis is separate from `ValidationPipeline`: it takes longer than
 * generation, so it is called on a finished blueprint.
 */
export function freshnessIssues(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, taken?: ReadonlyMap<string, number>): ValidationIssue[] {
  if (!burnsSpoilableFuel(bp, catalog)) return [];
  const first = check(bp, catalog, SECONDS, taken);
  if (!first) {
    return [{ code: 'FRESHNESS_NOT_CHECKED', severity: 'warning', blockId: bp.id,
      message: 'The blueprint is too large to check whether spoilable items stay fresh on the way' }];
  }
  // One too big for a long run stays with the first answer.
  return first.length ? check(bp, catalog, CONFIRM_SECONDS, taken) ?? first : first;
}

/** `undefined` means more events than worth computing. */
function check(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, seconds: number, taken?: ReadonlyMap<string, number>): ValidationIssue[] | undefined {
  const logs = simulateFreshness(bp, catalog, { seconds, reseedSeconds: RESEED_SECONDS, maxEvents: MAX_EVENTS, ...(taken && { taken }) });
  if (!logs) return undefined;
  const groups = new Map<string, Group>();
  for (const log of logs) {
    let group = groups.get(log.recipeId);
    if (!group) groups.set(log.recipeId, group = { recipeId: log.recipeId, logs: [], crafts: 0, planned: 0, waited: new Map() });
    group.logs.push(log);
    group.crafts += log.crafts;
    group.planned += log.planned;
    for (const [what, ticks] of log.waited) group.waited.set(what, (group.waited.get(what) ?? 0) + ticks);
  }
  const found = [...groups.values()].flatMap((group) => diagnose(group, bp, catalog, seconds) ?? []);
  // One stop drags the other machines along: the one closest to the cause is shown.
  found.sort((a, b) => a.order - b.order || a.share - b.share || (a.recipeId < b.recipeId ? -1 : 1));
  return found.slice(0, 1).map(({ issue }) => issue);
}

function diagnose(group: Group, bp: SpatialBlueprintIR, catalog: IGameDataCatalog, seconds: number):
  { order: number; share: number; recipeId: string; issue: ValidationIssue } | undefined {
  const { recipeId, logs, waited } = group;
  const recipe = catalog.getRecipe(recipeId);
  const lifeOf = (itemId: string) => catalog.getSpoilage?.(itemId)?.spoilTimeSec;
  // A backup that makes fuel from its own rot works only when there is rot.
  if (recipe.ingredients.every(({ itemId }) => recipe.results.some((r) => catalog.getSpoilage?.(r.itemId)?.resultItemId === itemId))) return undefined;
  const share = group.crafts / Math.max(1, group.planned);
  const tail = logs.length * seconds / 2 * TPS;
  const result = (order: number, code: typeof freshnessIssueCodes[number], text: string, advice = adviceFor(bp, catalog)) => ({ order, share, recipeId,
    issue: { code, severity: 'error' as const, message: `${text}. ${advice}`, blockId: bp.id, entityIds: logs.map(({ entity }) => entity.id) } });
  const catalyst = recipe.ingredients.find(({ itemId }) => lifeOf(itemId) !== undefined && recipe.results.some((r) => r.itemId === itemId));
  const life = catalyst && lifeOf(catalyst.itemId)!;
  const gap = Math.max(...logs.map(({ longestDry }) => longestDry)) / TPS;
  const starved = share < DEAD_SHARE && group.planned >= 2 && (waited.get('full') ?? 0) < tail / 2;
  if (!starved) {
    if (!life || gap < life * LOOP_GAP_SHARE) return undefined;
    return result(3, 'SPOILABLE_LOOP_STOPS', `${recipeId} stands without ${logs[0]!.fuelItemId} for up to ${Math.round(gap)} s and its ${catalyst.itemId} lives ${life} s: `
      + 'the loop dies and does not start again by itself');
  }
  const clogged = [...new Set(logs.flatMap((log) => [...log.clogged]))].sort((a, b) => (lifeOf(a) ?? 0) - (lifeOf(b) ?? 0))[0];
  if (clogged) {
    return result(0, 'SPOILAGE_CLOGS_MACHINE', `${clogged} spoils inside the ${recipeId} machine (it lives ${lifeOf(clogged)} s) `
      + 'and nothing takes the spoilage out, so the machine stops for good', CLOG_ADVICE);
  }
  const [why, ticks] = [...waited].filter(([what]) => what !== 'full').sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0] ?? [];
  const item = why === 'fuel' ? logs[0]!.fuelItemId : why;
  const itemLife = item && lifeOf(item);
  if (!item || !itemLife) return undefined;
  const idle = Math.round(100 * ticks! / tail);
  let spoiled = 0;
  let count = 0;
  for (const log of logs) { const seen = log.age.get(item); if (seen) { spoiled += seen[0]; count += seen[1]; } }
  const old = count ? Math.min(itemLife, Math.round(itemLife * spoiled / count)) : 0;
  // The old arrives but does not survive until the craft; the fresh, of which there is too little, is taken by machines ahead.
  return old >= itemLife / 2
    ? result(why === 'fuel' ? 1 : 2, 'SPOILS_ON_THE_WAY', `${item} spoils on the way to ${recipeId}: it arrives ${old} s old, lives ${itemLife} s, and the machine waits for it ${idle}% of the time`)
    : result(4, 'SPOILABLE_SHORTAGE', `${recipeId} waits for ${item} ${idle}% of the time: the machines before it take it, and what is left spoils in ${itemLife} s`);
}
