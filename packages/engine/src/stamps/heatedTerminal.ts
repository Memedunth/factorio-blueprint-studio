import type { BlockSpec, CardinalDir, IGameDataCatalog, PortSpec } from '@fbs/ir';
import type { TileGrid } from '../grid/tileGrid.js';

/**
 * West end of a heated row whose machines make two solid products. The arms drop both onto one lane of the product
 * belt, and the end sorts them:
 * - `sort`: each product leaves on its own port (uranium ore);
 * - `loop`: the recipe takes both products back (Kovarex). `held` returns to the machines first and only what the loop
 *   does not take leaves; `fed` returns with the right of way, and the outside supply fills the gaps.
 * Belts stand apart from each other, so a heat pipe passes beside every one of them.
 */
export type HeatedTerminal =
  | { kind: 'sort'; products: readonly [PortSpec, PortSpec] }
  | { kind: 'loop'; held: LoopItem; fed: LoopItem };

interface LoopItem {
  /** The port with the rate that crosses it once the loop is closed. */
  port: PortSpec;
  /** What the machines take per second. */
  gross: number;
}

/** Columns west of the first machine. */
export const terminalEntry: Record<HeatedTerminal['kind'], number> = { sort: 5, loop: 7 };

interface Belts { belt: string; tunnel: string; splitter: string }
type Warm = (tx: number, ty: number) => void;

/** The terminal of a block without fluids and with two solid products, or `undefined` if none fits. */
export function terminalOf(block: BlockSpec, catalog: IGameDataCatalog): HeatedTerminal | undefined {
  const [first, second, ...rest] = block.outputs;
  if (!first || !second || rest.length || [...block.inputs, ...block.outputs].some(({ isFluid }) => isFluid) || block.inputs.length > 2) return undefined;
  // What spoils in a stopped row needs a way out, and what a recycler cannot deliver has to be recycled again.
  if ([...block.inputs, ...block.outputs].some(({ itemId }) => catalog.getSpoilage?.(itemId))
    || block.inputs.some(({ itemId }) => catalog.getRecyclingRecipe?.(itemId)?.id === block.nodes[0]!.recipeId)) return undefined;
  const taken = (port: PortSpec) => block.inputs.find(({ itemId }) => itemId === port.itemId);
  const returned = [first, second].filter(taken);
  if (!returned.length) return { kind: 'sort', products: [first, second] };
  const held = returned.find((port) => port.ratePerSec > taken(port)!.ratePerSec);
  const fed = returned.find((port) => port.ratePerSec < taken(port)!.ratePerSec);
  if (!held || !fed) return undefined;
  const [back, supply] = [taken(held)!, taken(fed)!];
  return {
    kind: 'loop',
    held: { port: { ...held, ratePerSec: held.ratePerSec - back.ratePerSec }, gross: back.ratePerSec },
    fed: { port: { ...supply, ratePerSec: supply.ratePerSec - fed.ratePerSec }, gross: supply.ratePerSec }
  };
}

function placer(grid: TileGrid, { belt, tunnel }: Belts) {
  return {
    put: (tx: number, ty: number, dir: CardinalDir) => grid.place({ prototypeId: belt, tx, ty, dir }),
    dive: (tx: number, ty: number, dir: CardinalDir, undergroundType: 'input' | 'output') =>
      grid.place({ prototypeId: tunnel, tx, ty, dir, undergroundType })
  };
}

/** The first product leaves on `row`, the row of the product belt, the second one row south of it. */
export function placeSortTerminal(grid: TileGrid, warm: Warm, belts: Belts, { products }: HeatedTerminal & { kind: 'sort' }, row: number): void {
  const { put, dive } = placer(grid, belts);
  grid.place({ prototypeId: belts.splitter, tx: 3, ty: row, dir: 'W', splitterOutputPriority: 'right', splitterFilterItemId: products[0].itemId });
  for (let x = 0; x < 3; x++) put(x, row, 'W');
  dive(2, row + 1, 'W', 'input');
  dive(0, row + 1, 'W', 'output');
  warm(1, row + 1);
  for (let x = 1; x < terminalEntry.sort; x++) warm(x, row + 2);
}

/**
 * Closes both loops between the product belt on `row` and the ingredient belt on `feedRow`; both items join the latter
 * from opposite sides, a lane each. The outside supply enters on `row`, the surplus leaves on `outputRow`.
 */
export function placeLoopTerminal(grid: TileGrid, warm: Warm, belts: Belts, { held, fed }: HeatedTerminal & { kind: 'loop' },
  row: number, feedRow: number): { input: PortSpec; output: PortSpec; outputRow: number } {
  const { put, dive } = placer(grid, belts);
  const outputRow = row + 4;
  grid.place({ prototypeId: belts.splitter, tx: 6, ty: row - 1, dir: 'W', splitterOutputPriority: 'left', splitterFilterItemId: held.port.itemId });

  // The held item goes down column 5; a splitter there lets it out only once the loop backs up.
  const cross = feedRow - 2;
  for (let y = row; y < row + 3; y++) put(5, y, 'S');
  grid.place({ prototypeId: belts.splitter, tx: 4, ty: row + 3, dir: 'S', splitterOutputPriority: 'left' });
  for (let y = row + 4; y < cross - 1; y++) put(5, y, 'S');
  dive(5, cross - 1, 'S', 'input');
  dive(5, cross + 1, 'S', 'output');
  put(4, outputRow, 'W');
  dive(3, outputRow, 'W', 'input');
  dive(0, outputRow, 'W', 'output');

  // The fed item goes around it down column 1, where the outside supply joins from the west onto the same lane.
  for (let x = 5; x > 1; x--) put(x, row - 1, 'W');
  put(1, row - 1, 'S');
  put(0, row, 'E');
  put(1, row, 'S');
  dive(1, row + 1, 'S', 'input');
  dive(1, row + 3, 'S', 'output');
  for (let y = row + 4; y <= feedRow; y++) put(1, y, 'S');
  for (let x = 1; x < 5; x++) put(x, feedRow + 1, 'E');
  put(5, feedRow + 1, 'N');

  // Heat: a column on either side of the held item, joined under its belt, and a pocket at the ports.
  for (let y = row + 1; y < outputRow; y++) warm(0, y);
  warm(1, row + 2);
  for (let y = row; y <= feedRow; y++) warm(2, y);
  warm(3, row + 1);
  for (let y = row; y < row + 3; y++) warm(4, y);
  for (let y = outputRow + 1; y <= feedRow; y++) warm(4, y);
  warm(3, cross);
  for (let x = 5; x < terminalEntry.loop; x++) warm(x, cross);
  return { input: fed.port, output: held.port, outputRow };
}

/** What a player has to know to start a closed loop, in the words of `closeCatalystLoops`. */
export function heatedLoopLines(block: BlockSpec, { held, fed }: HeatedTerminal & { kind: 'loop' }, machines: number, rows: number,
  feedTiles: number, catalog: IGameDataCatalog): string[] {
  const node = block.nodes[0]!;
  const rate = (value: number) => `${Number(value.toPrecision(4))}/s`;
  const perCraft = (item: string) => catalog.getRecipe(node.recipeId).ingredients.find(({ itemId }) => itemId === item)!.amount;
  const [kept, brought] = [held.port.itemId, fed.port.itemId];
  // One lane of the feed belt of every row and of its way back, four items a tile, and one more craft in every machine.
  const stock = rows * (feedTiles + 4) * 4 + machines * perCraft(kept);
  return [
    `Catalyst loop (${kept} ${rate(held.port.ratePerSec)} out, ${brought} ${rate(fed.port.ratePerSec)} in): ${kept} and ${brought} go back to the machines first; the ports carry net rates.`,
    `Seed per ${node.machineId} before start (${machines} ${machines === 1 ? 'machine' : 'machines'}): ${perCraft(kept)} ${kept}, ${perCraft(brought)} ${brought} (optional: the input brings it).`,
    'A blocked output stops the loop with it; the block resumes when the output clears.',
    `${kept} leaves only once the loop holds its stock, about ${stock} more on its belt and in the machines; pre-fill it to deliver at once.`
  ];
}
