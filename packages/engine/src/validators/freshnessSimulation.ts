import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { TPS } from '../simulation/clock.js';
import { HELD, NO_FUEL, OUTPUT_FULL } from '../simulation/machines.js';
import type { Machine } from '../simulation/machines.js';
import { buildWorld } from '../simulation/world.js';
import type { World } from '../simulation/world.js';

export interface FreshnessSimOptions {
  /** How many seconds of game to live through. `MachineLog` counters are for the second half: the first is startup. */
  seconds: number;
  /** How long the player keeps repeating the loop seed, s (blueprint description: the first half hour). */
  reseedSeconds: number;
  /** Do not count more events: the blueprint is too big. */
  maxEvents: number;
  /** How much of each product is taken, items/s: the rest stands on the output belt. Without an entry, as with fluids, the output is taken fully. */
  taken?: ReadonlyMap<string, number>;
}

export interface MachineLog {
  entity: PlacedEntity;
  recipeId: string;
  /** Crafts: how many were made and how many there should be by plan. */
  crafts: number;
  planned: number;
  /** What a machine waited for, ticks: an item, `fuel` or `full` (output clogged). */
  waited: Map<string, number>;
  /** The longest downtime without fuel, ticks. */
  longestDry: number;
  /** What spoiled in a machine from which nobody removes rot. */
  clogged: Set<string>;
  /** The fuel a machine takes and the average spoilage (0…1) of each item when it arrives there: sum and count. */
  fuelItemId: string | undefined;
  age: Map<string, [number, number]>;
}

/** The factory simulation read for spoilage: only the machines that touch spoilables and those that feed them. */
export function simulateFreshness(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, options: FreshnessSimOptions): MachineLog[] | undefined {
  const { seconds, reseedSeconds, maxEvents, taken } = options;
  const world = buildWorld(bp, catalog, { supply: 'planned', reseedSeconds, ...(taken && { taken }) });
  const { clock, items } = world;
  const until = seconds * TPS;
  const tail = until / 2;
  if (!clock.run(tail, maxEvents)) return undefined;
  for (const machine of world.machines.values()) machine.reset(tail);
  if (!clock.run(until, maxEvents)) return undefined;
  const name = (why: number) => why === OUTPUT_FULL ? 'full' : why === NO_FUEL ? 'fuel' : why === HELD ? 'circuit' : items.ids[why]!;
  return [...judged(world)].map((machine) => {
    const { crafts, waited, longestDry } = machine.reset(until);
    return {
      entity: machine.entity, recipeId: machine.recipe.id, crafts, planned: tail * machine.share / machine.duration, longestDry,
      waited: new Map([...waited].map(([why, ticks]) => [name(why), ticks])), clogged: new Set([...machine.rotten].map(name)),
      fuelItemId: items.ids[machine.fuelItem], age: new Map([...machine.age].map(([item, seen]) => [items.ids[item]!, seen]))
    };
  });
}

/** All machines are simulated: a consumer lacking something else stops its suppliers too. Only those touching spoilables and those feeding them are judged. */
function judged({ machines, items }: World): Set<Machine> {
  const spoils = (id: string) => items.life[items.of(id)]! < Infinity;
  const alive = new Set<Machine>();
  const needed = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const machine of machines.values()) {
      if (alive.has(machine)) continue;
      const { ingredients, results } = machine.recipe;
      if (machine.fuelItem < 0 && ![...ingredients, ...results].some(({ itemId }) => spoils(itemId)) && !results.some(({ itemId }) => needed.has(itemId))) continue;
      alive.add(machine);
      for (const { itemId } of ingredients) needed.add(itemId);
      grew = true;
    }
  }
  return alive;
}
