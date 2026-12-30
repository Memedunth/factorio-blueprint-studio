import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, RecipePrototype } from '@fbs/ir';
import { getActiveFluidPorts, oppositeDirection } from '../../grid/fluidGeometry.js';
import { getEntityFootprint } from '../../grid/tileGrid.js';
import { hubBelow } from '../shipCanvas.js';
import type { Point, ShipCanvas } from '../shipCanvas.js';
import { shipParts, undergroundBeltOf } from '../shipParts.js';
import type { ShipParts } from '../shipParts.js';
import { ShipRequestError } from '../types.js';
import type { FoundryChainSpec, ModulePort, ShipModule } from './contract.js';

// --- Shared by production modules ----------------------------------------------------------------------------------

/** Crushing a chunk into several products whose remains come back. */
export interface HeavyCrushing {
  chunkId: string;
  recipe: RecipePrototype;
}

/** Buildings and recipes of heavy production, chosen from the catalog by properties. */
export interface HeavyParts {
  ship: ShipParts;
  foundry: EntityPrototype;
  /** The fastest assembling machine. */
  assembler: EntityPrototype;
  melting: RecipePrototype;
  castPlate: RecipePrototype;
  castSteel: RecipePrototype;
  moltenId: string;
  /** Smelting flux: a hub import. */
  fluxId: string;
  steelId: string;
  ore: HeavyCrushing;
  /** Carbonic chunks → both explosive ingredients. */
  carbonic: HeavyCrushing;
  /** The first solid explosive ingredient is made by a second chemical plant: carbon + sulfur → coal. */
  coal: RecipePrototype;
  explosives: RecipePrototype;
  explosivesId: string;
  rocket: { itemId: string; recipe: RecipePrototype };
  rail: { itemId: string; recipe: RecipePrototype; cableId: string };
}

const cache = new WeakMap<IGameDataCatalog, HeavyParts>();

export function heavyParts(catalog: IGameDataCatalog): HeavyParts {
  let parts = cache.get(catalog);
  if (!parts) {
    parts = findHeavyParts(catalog);
    cache.set(catalog, parts);
  }
  return parts;
}

export const solidsOf = ({ ingredients }: RecipePrototype): string[] => ingredients.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId);
const usesFluid = ({ ingredients }: RecipePrototype) => ingredients.some(({ isFluid }) => isFluid);

function findHeavyParts(catalog: IGameDataCatalog): HeavyParts {
  const ship = shipParts(catalog);
  const need = <T>(found: T | undefined, what: string): T => {
    if (found === undefined) throw new ShipRequestError('SHIP_NO_PROTOTYPE', `The data set has no ${what}`, { what });
    return found;
  };
  const { plateId, oreId, crushing } = ship.ammo;
  const fastest = (recipe: RecipePrototype) =>
    need(catalog.getMachinesForRecipe(recipe).filter(({ energySourceType }) => energySourceType === 'electric').at(-1), `electric machine for ${recipe.id}`);
  /** A recipe from fluid only. */
  const cast = (itemId: string) => catalog.getRecipesProducing(itemId).find(({ ingredients }) => ingredients.length === 1 && ingredients[0]!.isFluid);
  const castPlate = need(cast(plateId), `casting of ${plateId}`);
  const moltenId = castPlate.ingredients[0]!.itemId;
  const melting = need(catalog.getRecipesProducing(moltenId).find((recipe) => solidsOf(recipe).length === 2 && solidsOf(recipe).includes(oreId)), `melting of ${oreId}`);

  const chunks = new Set(ship.space.connections.flatMap(({ spawns }) => spawns).filter(({ isChunk }) => isChunk).map(({ asteroidId }) => asteroidId));
  const crushed = (itemId: string) => catalog.getRecipesProducing(itemId).filter(({ ingredients }) => ingredients.length === 1 && chunks.has(ingredients[0]!.itemId));
  /** Turret ammo, except what the ship makes from plates alone. */
  const turretAmmo = (catalog.listAmmo?.() ?? []).filter((itemId) => itemId !== ship.ammo.itemId
    && (catalog.listEntities?.() ?? []).some(({ turret }) => turret?.ammoCategory !== undefined && turret.ammoCategory === catalog.getAmmo?.(itemId)?.category))
    .flatMap((itemId) => catalog.getRecipesProducing(itemId).filter((recipe) => !usesFluid(recipe)).map((recipe) => ({ itemId, recipe })));

  // Explosives: water and two solid ingredients; one comes from crushing, the other from chemistry on the same crushing.
  const chain = (explosivesId: string) => catalog.getRecipesProducing(explosivesId).flatMap((explosives) => {
    if (!usesFluid(explosives) || solidsOf(explosives).length !== 2) return [];
    return solidsOf(explosives).flatMap((direct) => crushed(direct).flatMap((recipe) => {
      const other = solidsOf(explosives).find((itemId) => itemId !== direct)!;
      const given = new Set(recipe.results.map(({ itemId }) => itemId));
      return catalog.getRecipesProducing(other).filter((coal) => usesFluid(coal) && solidsOf(coal).every((itemId) => given.has(itemId)))
        .map((coal) => ({ explosivesId, explosives, coal, carbonic: { chunkId: recipe.ingredients[0]!.itemId, recipe } }));
    }));
  })[0];
  const rockets = need(turretAmmo.flatMap(({ itemId, recipe }) => {
    const other = solidsOf(recipe).filter((id) => id !== plateId);
    const found = recipe.ingredients.length === 2 && other.length === 1 ? chain(other[0]!) : undefined;
    return found ? [{ ...found, rocket: { itemId, recipe } }] : [];
  })[0], 'turret ammunition made of plates and explosives');
  const rails = need(turretAmmo.flatMap(({ itemId, recipe }) => {
    const solids = solidsOf(recipe);
    const steelId = solids.find((id) => cast(id)?.ingredients[0]!.itemId === moltenId);
    const cableId = solids.find((id) => id !== steelId && id !== rockets.explosivesId);
    return solids.length === 3 && solids.includes(rockets.explosivesId) && steelId && cableId ? [{ steelId, rail: { itemId, recipe, cableId } }] : [];
  })[0], 'turret ammunition made of steel and explosives');
  return {
    ship, foundry: fastest(castPlate), assembler: fastest(ship.ammo.recipe), melting, castPlate, castSteel: cast(rails.steelId)!, moltenId,
    fluxId: solidsOf(melting).find((itemId) => itemId !== oreId)!, ore: { chunkId: crushing.chunkId, recipe: crushing.recipe }, ...rockets, ...rails
  };
}

const amountOf = (list: RecipePrototype['results'], itemId: string) =>
  list.reduce((sum, entry) => sum + (entry.itemId === itemId ? entry.amount : 0), 0);
export const ingredientOf = ({ ingredients }: RecipePrototype, itemId: string) => amountOf(ingredients, itemId);
export const resultOf = ({ results }: RecipePrototype, itemId: string) => amountOf(results, itemId);
/** Cycles per second of one machine. */
export const craftsPerSecond = (machine: EntityPrototype, recipe: RecipePrototype) => (machine.craftingSpeed ?? 1) / recipe.craftTimeSec;
/** Consumption of a machine running share `share` of the time. */
export const machineKW = (machine: EntityPrototype, share = 1) => (machine.electricPowerKW ?? 0) * share + (machine.electricDrainKW ?? 0);

/** Module inserters wait more than they move: stand 2.1.28 gave 0.05 to 0.1 of their power. */
const armDuty = 0.1;
/** An inserter waits for the machine cycle. */
const armShare = 0.85;
/** The stack inserter right after it is unlocked: later research only speeds it up. */
export const bulkRate = ({ fastArm, bulkHand }: ShipParts, kind: 'beltItemsPerSecond' | 'directItemsPerSecond') => (fastArm[kind] ?? 0) * bulkHand * armShare;

type Extra = Parameters<ShipCanvas['place']>[4];
interface Piece { prototype?: EntityPrototype; dx: number; dy: number; dir: CardinalDir; extra: Extra }

/**
 * A module drawing sheet in its own coordinates. `mirror` swaps east and west; `turn` rotates the module by half a turn:
 * it also swaps the sides but leaves the chemistry connections correct, as they have no mirror.
 */
export class ModuleSheet {
  private readonly pieces: Piece[] = [];
  private readonly links: Array<[number, number]> = [];
  private readonly inlets: ModulePort[] = [];
  private readonly outlets: ModulePort[] = [];
  private machinesKW = 0;
  private readonly byMachine = new Map<string, number>();
  private readonly turned: boolean;
  private readonly flipped: boolean;

  constructor(private readonly parts: ShipParts, readonly width: number, readonly height: number, side: 'plain' | 'mirror' | 'turn') {
    this.turned = side === 'turn';
    this.flipped = side !== 'plain';
  }

  place(prototype: EntityPrototype, dx: number, dy: number, dir: CardinalDir = 'N', extra: Extra = {}): number {
    const { width, height } = getEntityFootprint(prototype, dir);
    return this.add({ prototype, dx: this.flipped ? this.width - dx - width : dx, dy: this.turned ? this.height - dy - height : dy, dir: this.dir(dir), extra });
  }

  /** A machine running share `share` of the time. */
  machine(prototype: EntityPrototype, dx: number, dy: number, recipe: RecipePrototype, share: number, dir: CardinalDir = 'N'): number {
    this.machinesKW += machineKW(prototype, share);
    this.byMachine.set(prototype.id, (this.byMachine.get(prototype.id) ?? 0) + share * (prototype.electricPowerKW ?? 0));
    return this.place(prototype, dx, dy, dir, { recipeId: recipe.id });
  }

  /** An inserter taking from side `from`. */
  arm(prototype: EntityPrototype, dx: number, dy: number, from: CardinalDir, extra: Extra = {}): number {
    this.machinesKW += machineKW(prototype, armDuty);
    return this.place(prototype, dx, dy, from, extra);
  }

  /** A straight belt from `from` to `to`; assembly chooses the speed. */
  belt([ax, ay]: Point, [bx, by]: Point, dir: CardinalDir, extra: Extra = {}): number[] {
    const placed: number[] = [];
    for (let i = 0, steps = Math.abs(bx - ax) + Math.abs(by - ay); i <= steps; i++) {
      const [dx, dy] = [ax + Math.sign(bx - ax) * i, ay + Math.sign(by - ay) * i];
      placed.push(this.add({ dx: this.dx(dx), dy: this.dy(dy), dir: this.dir(dir), extra }));
    }
    return placed;
  }

  pipes(points: readonly Point[]): void {
    for (const [dx, dy] of points) this.place(this.parts.pipe, dx, dy);
  }

  wire(from: number, to: number): void {
    this.links.push([from, to]);
  }

  inlet(port: ModulePort): void {
    this.inlets.push(this.port(port));
  }

  outlet(port: ModulePort): void {
    this.outlets.push(this.port(port));
  }

  finish(): ShipModule {
    const { width, height, pieces, links, inlets, outlets } = this;
    return {
      width, height, inlets, outlets, voids: [], averagePowerKW: this.machinesKW, machineKW: this.byMachine,
      lay(canvas, tx, ty) {
        const placed: PlacedEntity[] = pieces.map(({ prototype, dx, dy, dir, extra }) => canvas.place(prototype ?? canvas.parts.belt, tx + dx, ty + dy, dir, extra));
        for (const [from, to] of links) canvas.wire(placed[from]!, placed[to]!);
      }
    };
  }

  private add(piece: Piece): number {
    return this.pieces.push(piece) - 1;
  }

  private dx(dx: number): number {
    return this.flipped ? this.width - 1 - dx : dx;
  }

  private dy(dy: number): number {
    return this.turned ? this.height - 1 - dy : dy;
  }

  private dir(dir: CardinalDir): CardinalDir {
    return this.turned || (this.flipped && (dir === 'E' || dir === 'W')) ? oppositeDirection[dir] : dir;
  }

  private port({ dx, dy, side, lane, ...rest }: ModulePort): ModulePort {
    const flippedLane = lane && this.flipped && !this.turned ? (lane === 'left' ? 'right' : 'left') : lane;
    return { ...rest, dx: this.dx(dx), dy: this.dy(dy), side: this.dir(side), ...(flippedLane && { lane: flippedLane }) };
  }
}

/** Output inserters stop when the hub has enough. */
export const stopAt = (itemId: string, limit: number | undefined): Extra => limit === undefined ? {} : { controlBehavior: hubBelow(itemId, limit) };

/**
 * A crusher in columns 1–2 from row `dy` and an inserter to it from the river in the west of the module.
 *
 * In some cycles the crusher returns a chunk. It would not land on a full river, and a chunk stacks to 1, so the crusher
 * would stall forever (stand 2.1.28). There is nowhere to throw it from the middle of a ship: the game does not allow
 * closing a hole in the foundation. So it goes by its own loop back into the crusher, and the river inserter waits while
 * the loop is empty: chunks are not lost and nothing can clog.
 * The loop takes two rows on side `side`.
 */
export function chunkFeed(sheet: ModuleSheet, { crusher, fastArm }: ShipParts, { chunkId, recipe }: HeavyCrushing, dy: number, side: 'N' | 'S', perSecond: number): void {
  sheet.machine(crusher, 1, dy, recipe, perSecond / craftsPerSecond(crusher, recipe));
  const [arms, belt] = side === 'S' ? [dy + crusher.baseHeight, dy + crusher.baseHeight + 1] : [dy - 1, dy - 2];
  const chunk = { inserterFilterItemId: chunkId };
  sheet.arm(fastArm, 1, arms, oppositeDirection[side], chunk);
  sheet.arm(fastArm, 2, arms, side, chunk);
  let last = sheet.arm(fastArm, 0, dy + 1, 'W', {
    ...chunk, controlBehavior: { circuit_enabled: true, circuit_condition: { first_signal: { name: chunkId }, constant: 1, comparator: '<' } }
  });
  // Both loop tiles read their contents, the inserter sees the sum.
  for (const tile of sheet.belt([1, belt], [2, belt], 'E', { controlBehavior: { circuit_read_hand_contents: true, circuit_contents_read_mode: 1 } })) {
    sheet.wire(last, tile);
    last = tile;
  }
  sheet.inlet({ kind: 'arm', item: chunkId, dx: -1, dy: dy + 1, side: 'W', perSecond: perSecond * (1 - resultOf(recipe, chunkId)) });
}

// --- Foundry chain -------------------------------------------------------------------------------------------------

/**
 * Foundry chain: crusher → melting foundry → one or two plate foundries with magazine assembling machines, a steel foundry
 * if needed. Chunks from the west, the rest from the east and north.
 *
 * A single plate foundry stands right above the melting one, connection to connection. Several stand above a common pipe
 * row.
 */
export function foundryChain(catalog: IGameDataCatalog, spec: FoundryChainSpec): ShipModule {
  const parts = heavyParts(catalog);
  const { ship, foundry, assembler, melting, castPlate, castSteel, moltenId, fluxId, steelId, ore } = parts;
  const { fastArm, bulkArm, ammo } = ship;
  const { magazinesPerSecond, platesPerSecond, steelPerSecond, stockLimit } = spec;
  const output = (recipe: RecipePrototype, itemId: string) => craftsPerSecond(foundry, recipe) * resultOf(recipe, itemId) * (1 + (foundry.baseProductivity ?? 0));

  const plateRate = output(castPlate, ammo.plateId);
  const platesEach = ingredientOf(ammo.recipe, ammo.plateId);
  const magazineRate = Math.min(craftsPerSecond(assembler, ammo.recipe), plateRate / platesEach);
  const casters = Math.max(1, Math.ceil(magazinesPerSecond / magazineRate - 1e-9), Math.ceil((magazinesPerSecond * platesEach + platesPerSecond) / plateRate - 1e-9));
  const steel = steelPerSecond > 0;
  const steelRate = steel ? output(castSteel, steelId) : 0;
  const molten = casters * craftsPerSecond(foundry, castPlate) * ingredientOf(castPlate, moltenId)
    + (steel ? craftsPerSecond(foundry, castSteel) * ingredientOf(castSteel, moltenId) : 0);
  const meltShare = molten / output(melting, moltenId);
  if (casters > 2 || platesPerSecond > bulkRate(ship, 'beltItemsPerSecond') || steelPerSecond > steelRate || meltShare > 1) {
    throw new Error(`Foundry chain: ${magazinesPerSecond} magazines, ${platesPerSecond} plates and ${steelPerSecond} steel per second need more than one chain`);
  }
  const magazines = magazinesPerSecond > 0 ? Math.min(casters * magazineRate, (casters * plateRate - platesPerSecond) / platesEach) : 0;
  const castShare = (magazines * platesEach + platesPerSecond) / (casters * plateRate);

  const onRing = spec.onRing ?? false;
  if (onRing && (casters !== 2 || steel || spec.mirrored || !platesPerSecond)) throw new Error('Foundry chain: only two plate casters without steel stand on a ring');
  const size = foundry.baseHeight;
  const direct = casters === 1 && !steel;
  const lower = direct ? size : size + 1;
  /** Inserter column right of the foundries. */
  const right = 4 + foundry.baseWidth * (direct ? 1 : 2);
  const width = right + 1 + (casters > 1 ? assembler.baseWidth : 0);
  const sheet = new ModuleSheet(ship, width, lower + size, spec.mirrored ? 'mirror' : 'plain');

  // Melting and crusher.
  const crafts = craftsPerSecond(foundry, melting) * meltShare;
  const oreRate = crafts * ingredientOf(melting, ammo.oreId);
  const crushRate = oreRate / resultOf(ore.recipe, ammo.oreId);
  sheet.machine(foundry, 4, lower, melting, meltShare);
  for (let i = 0; i < Math.ceil(oreRate / bulkRate(ship, 'directItemsPerSecond')); i++) sheet.arm(bulkArm, 3, lower + i, 'W', { inserterFilterItemId: ammo.oreId });
  chunkFeed(sheet, ship, ore, lower, direct ? 'S' : 'N', crushRate);

  // Flux: with one foundry from the east, otherwise the east is taken and it comes from below.
  const flux = { inserterFilterItemId: fluxId };
  const fluxRate = crafts * ingredientOf(melting, fluxId);
  if (direct) {
    sheet.arm(fastArm, right, lower + size - 1, 'E', flux);
    sheet.inlet({ kind: 'arm', item: fluxId, dx: width, dy: lower + size - 1, side: 'E', perSecond: fluxRate });
  } else {
    sheet.arm(fastArm, 3, lower + size - 1, 'W', flux);
  }
  if (onRing) {
    sheet.arm(fastArm, 0, lower + size - 1, 'W', flux);
    sheet.belt([1, lower + size - 1], [2, lower + size - 1], 'E');
    sheet.inlet({ kind: 'arm', item: fluxId, dx: -1, dy: lower + size - 1, side: 'W', perSecond: fluxRate });
  } else if (!direct) {
    sheet.belt([2, lower + size - 1], [2, lower + size - 1], 'N');
    sheet.inlet({ kind: 'belt', item: fluxId, dx: 2, dy: lower + size - 1, side: 'S', perSecond: fluxRate });
  }

  /** An eastward inserter: past the module edge or onto own belt to the edge. On a belt running away from the inserter it drops onto the right lane. */
  const eastward = (itemId: string, dy: number, perSecond: number, from = right) => {
    sheet.arm(bulkArm, from, dy, 'W');
    if (from + 1 < width) sheet.belt([from + 1, dy], [width - 1, dy], 'E');
    sheet.outlet(from + 1 < width
      ? { kind: 'belt', item: itemId, dx: width - 1, dy, side: 'E', lane: spec.mirrored ? 'left' : 'right', perSecond }
      : { kind: 'arm', item: itemId, dx: width, dy, side: 'E', perSecond });
  };
  // Plate foundries: the magazine machine left of the first and right of the second.
  for (let i = 0; i < casters; i++) {
    sheet.machine(foundry, 4 + foundry.baseWidth * i, 0, castPlate, castShare);
    if (!magazines) continue;
    const [feed, machine] = i ? [right, right + 1] : [3, 0];
    sheet.arm(bulkArm, feed, 2, i ? 'W' : 'E');
    sheet.machine(assembler, machine, 1, ammo.recipe, magazines / casters / craftsPerSecond(assembler, ammo.recipe));
    sheet.arm(fastArm, machine + 1, 0, 'S', stopAt(ammo.itemId, stockLimit));
    sheet.outlet({ kind: 'arm', item: ammo.itemId, dx: machine + 1, dy: -1, side: 'N', perSecond: magazines / casters });
  }
  if (onRing) {
    // Below the right assembling machine: the east edge of the module is taken by the ring.
    const [from, last] = [right, width - 1];
    sheet.arm(bulkArm, from, size - 1, 'W');
    sheet.belt([from + 1, size - 1], [from + 1, size - 1], 'S');
    sheet.belt([from + 1, size], [last - 1, size], 'E');
    sheet.belt([last, size], [last, size], 'N');
    sheet.place(undergroundBeltOf(catalog, ship.belts.at(-1)!), last, size - 1, 'N', { undergroundType: 'input' });
    sheet.outlet({ kind: 'belt', item: ammo.plateId, dx: last, dy: size - 1, side: 'N', perSecond: platesPerSecond });
  } else if (platesPerSecond > 0) eastward(ammo.plateId, size - 1, platesPerSecond, 4 + foundry.baseWidth * casters);
  if (steel) {
    sheet.machine(foundry, 4 + foundry.baseWidth, lower, castSteel, 1, 'S');
    eastward(steelId, lower + size - 1, steelRate);
  }

  if (!direct) {
    // A pipe row from the melting output to the inputs of the rest: the real connections are taken because a foundry has no mirror.
    const column = (left: number, recipe: RecipePrototype, dir: CardinalDir) => {
      const port = getActiveFluidPorts(foundry, recipe, dir)[0]!;
      return left + (spec.mirrored ? foundry.baseWidth - 1 - port.dx : port.dx);
    };
    const taps = [column(4, melting, 'N'), ...Array.from({ length: casters }, (_, i) => column(4 + foundry.baseWidth * i, castPlate, 'N')),
      ...(steel ? [column(4 + foundry.baseWidth, castSteel, 'S')] : [])];
    const from = Math.min(...taps);
    sheet.pipes(Array.from({ length: Math.max(...taps) - from + 1 }, (_, i): Point => [from + i, size]));
  }
  return sheet.finish();
}
