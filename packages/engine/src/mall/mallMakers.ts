import { mallEpsilon, MallRequestError } from './mallModel.js';
import { productPerCraft, solidOf } from './mallPlan.js';
import type { MallCell, MallPlan, MallTrunk } from './mallPlan.js';

/** A trunk as the layout draws it. Trunks with makers have fixed rows and belts. */
export interface LaidTrunk extends MallTrunk {
  /** Materials of each belt, lane by lane; the first belt is the upper one. */
  belts: string[][];
  /** Only for makers: the machines of both rows, each row with one product. */
  makers?: { upper: MallCell[]; lower: MallCell[] };
}

/** A material the mall makes for itself. */
export interface MallMade {
  itemId: string;
  machines: number;
  /** All of it that empty chests need. */
  total: number;
  /** The most its machines give. */
  ratePerSecond: number;
}

/** A mall fills up in about this time anyway, so more makers would only take room and material. */
const sensibleSeconds = 600;
/** Arms on one side of a belt drop on one lane of it, and more machines than this rarely fit it. */
export const mostMakers = 8;
/** Materials of a maker that its near belt holds: one for each lane. */
const nearLanes = 2;

/** Items of every material that empty chests need, the materials of the made ones included. */
export function materialTotals(plan: MallPlan, craftsOf: ReadonlyMap<MallCell, number>): Map<string, number> {
  const totals = new Map<string, number>();
  const add = (itemId: string, items: number) => totals.set(itemId, (totals.get(itemId) ?? 0) + items);
  for (const [{ materials, outer }, crafts] of craftsOf) for (const { itemId, amount } of outer ? [...materials, outer] : materials) add(itemId, crafts * amount);
  for (const { itemId, recipe } of [...plan.made].reverse()) {
    const crafts = Math.ceil(totals.get(itemId)! / productPerCraft(plan.machine, recipe) - mallEpsilon);
    for (const ingredient of recipe.ingredients) add(ingredient.itemId, crafts * ingredient.amount);
  }
  return totals;
}

/**
 * Rows of machines that make materials for the belts of the mall. Every product has a row and a belt of its own, and two rows
 * share a trunk: the lower one may take what the upper one makes. `rateOf` is what one machine gives with its arms.
 */
export function planMakers(
  { made, machine }: MallPlan, totals: ReadonlyMap<string, number>, beltRate: number, rateOf: (cell: MallCell, belts: readonly string[][]) => number,
  splitBelts: (materials: readonly string[]) => string[][]
): { trunks: LaidTrunk[]; made: MallMade[] } {
  const slowestMaterial = Math.max(0, ...[...totals].filter(([itemId]) => !made.some((maker) => maker.itemId === itemId)).map(([, items]) => items / beltRate));
  const seconds = Math.max(sensibleSeconds, slowestMaterial);
  const reports: MallMade[] = [];
  const groups = made.map(({ itemId, recipe, machines }) => {
    const cell: MallCell = {
      index: 0, recipe, itemId, amount: productPerCraft(machine, recipe), isMaker: true, parts: [],
      materials: solidOf(recipe).map(({ itemId: id, amount }) => ({ itemId: id, amount }))
    };
    const materials = cell.materials.map(({ itemId: id }) => id);
    const belts = materials.length <= nearLanes ? [materials] : splitBelts(materials);
    const rate = rateOf(cell, belts);
    const total = totals.get(itemId)!;
    if (machines !== undefined && !(Number.isInteger(machines) && machines >= 1 && machines <= mostMakers)) {
      throw new MallRequestError('MALL_MAKERS', `${itemId} has 1 to ${mostMakers} machines, not ${machines}`);
    }
    // One side of a belt carries half of it.
    const fitting = Math.max(1, Math.min(mostMakers, Math.floor(beltRate / 2 / rate + mallEpsilon)));
    const count = machines ?? Math.min(fitting, Math.max(1, Math.ceil(total / (rate * seconds) - mallEpsilon)));
    reports.push({ itemId, machines: count, total, ratePerSecond: Math.min(beltRate / 2, rate * count) });
    return { belts, cells: Array.from({ length: count }, () => ({ ...cell })) };
  });
  const trunks: LaidTrunk[] = [];
  while (groups.length) {
    const upper = groups.shift()!;
    const lower = upper.belts.length === 1 && groups[0]?.belts.length === 1 ? groups.shift() : undefined;
    const belts = [...upper.belts, ...lower?.belts ?? []];
    const cells = [...upper.cells, ...lower?.cells ?? []].map((cell, index) => Object.assign(cell, { index }));
    trunks.push({
      materials: [...new Set(belts.flat())], belts, cells, chains: cells.map((cell) => [cell]), makers: { upper: upper.cells, lower: lower?.cells ?? [] }
    });
  }
  return { trunks, made: reports };
}
