import type { ControlBehavior, EntityPrototype, IGameDataCatalog, ModuleEffects, PlacedEntity } from '@fbs/ir';
import type { LogisticRequestFiltersDTO } from '../../codec/blueprintCodec.js';
import { discoverNuclearFuel, selectNuclearParts } from '../../power/nuclearModel.js';
import { hubBelow, ShipCanvas, tileKey } from '../shipCanvas.js';
import type { Point } from '../shipCanvas.js';
import { undergroundBeltOf } from '../shipParts.js';
import type { CrushingPart, PropellantPart, ShipParts } from '../shipParts.js';
import { ShipRequestError } from '../types.js';
import { getEntityFootprint } from '../../grid/tileGrid.js';
import { heavyColumns } from './contract.js';
import type { HeavyBow, HeavyColumns, WeaponSet } from './contract.js';
import { heavyBow, heavyFlank } from './heavyBow.js';
import { foundryChain, heavyParts, ingredientOf, resultOf } from './foundryChain.js';
import type { HeavyParts } from './foundryChain.js';
import { layHeavyStern, sternRows } from './heavyStern.js';
import { nuclearStrip } from './nuclearStrip.js';
import type { NuclearStrip, ShipModule } from './contract.js';
import { rocketCell } from './rocketCell.js';

/**
 * Layout of a heavy ship. From bow to stern: bow, ammo feed and cargo bays, hub with crushers, chemistry and ice
 * melting, rocket cell, foundry chain, reactor next to the tanks, thrusters.
 *
 * Chunks travel on a ring: down the left side to the stern, under the reactor to the east, up the right side to the bow
 * and back above the bays. Every consumer stands right by the ring and takes its own with a filter, so nothing needs
 * sorting. The ring is also a buffer. On the same ring the hub sends calcite to the foundries and fuel cells to the
 * reactor, and the reactor sends used cells overboard. Long-handed inserters near the stern throw out each kind above its
 * limit, so the ring does not clog.
 *
 * Ammo rides into the hub on the belt `trunk`: magazines and rockets on the left lane, plates for the rocket cell on the
 * right.
 */
export const heavyShipWidth = 28;
export const heavyFrame = heavyColumns(heavyShipWidth);
const { chunkLeft, chunkRight, innerLeft, innerRight } = heavyFrame;

/** The quantities the layout depends on. */
export interface HeavySize {
  weapons: WeaponSet;
  cargoBays: number;
  /** Collectors on EACH side. */
  collectors: number;
  /** Storage tanks of each of the two fuel kinds and water tanks. */
  propellantTanks: number;
  waterTanks: number;
  thrusters: number;
  thrusterQualityId?: string;
  /** The share up to which the pumps fill the working tanks. */
  thrusterFill: number;
  /** At least this many solar panels. */
  panels: number;
  /** Free rows under the reactor: panels that have no room elsewhere go there. */
  panelRows?: number;
  /** How much of an item the hub accumulates: ore, coal, magazines, rockets. */
  stock: ReadonlyMap<string, number>;
  requests: LogisticRequestFiltersDTO;
  /**
   * Promethium ship only: collectors on EACH side beyond `collectors`, how many chunks the hub takes and the rows of
   * underground storage in front of it; 0 means no storage.
   */
  promethium?: { itemId: string; collectors: number; hold: number; storeRows: number };
}

/** Canvas rows. */
export interface HeavyRows {
  bow: number;
  /** Top and bottom rows of the ring. */
  ringTop: number;
  ringBottom: number;
  plants: number;
  cell: number;
  chain: number;
  strip: number;
  /** The last thruster row. */
  last: number;
}

export interface HeavyLayout {
  canvas: ShipCanvas;
  tiles: readonly Point[];
  hub: PlacedEntity;
  rows: HeavyRows;
  bow: HeavyBow;
  strip: NuclearStrip;
  panels: number;
  /** Consumption at full operation. */
  powerKW: number;
  /** Ammo on the belts and in the turrets. */
  fill: { magazines: number; rockets: number; railRounds?: number };
}

export const plantRow = 9;
const cellRow = 15;
/** Between the cell and the chain are the rows of plates and magazines. */
export const chainRow = 26;
const stripRow = 37;
/** Rows near the stern where the ring throws the excess overboard. */
const dumpRows = 5;
export const flankRows = ({ ringTop, ringBottom }: Pick<HeavyRows, 'ringTop' | 'ringBottom'>): number => ringBottom - dumpRows - ringTop;

export const maxPropellantTanks = 6;

export function heavyRows(size: Pick<HeavySize, 'cargoBays' | 'propellantTanks' | 'waterTanks' | 'panelRows'>, bowHeight: number, parts: ShipParts, stripHeight: number): HeavyRows {
  const bays = bayPlaces(size.cargoBays);
  const ringTop = Math.min(feedTop - 1, ...bays.map(([, ty]) => ty - 1));
  const tank = parts.tank.baseHeight;
  const ringBottom = stripRow + Math.max(stripHeight, tank * size.propellantTanks + sternRows.pump, tank * size.waterTanks) + (size.panelRows ?? 0);
  return {
    bow: ringTop - jogRows - bowHeight, ringTop, ringBottom, plants: plantRow, cell: cellRow, chain: chainRow, strip: stripRow,
    last: ringBottom + sternRows.rail + 2 + parts.thruster.baseHeight
  };
}

/** The topmost row of the ammo feed. */
export const feedTop = -4;
/** Bow belts are one column left of the feed belts: otherwise left of them there would be one column of bays instead of two. */
export const jogRows = 2;
export const stemA = 0;
export const stemB = 1;

/**
 * Top left tiles of the bays: each touches the hub or the previous one. Two columns left of the ammo belts, one to the
 * right; next to the right one there is room left for panels.
 */
export function bayPlaces(count: number): Point[] {
  const places: Point[] = [];
  for (let i = 0; places.length < count; i++) {
    const ty = -2 - 4 * i;
    places.push([-8, ty], [i ? 2 : 4, ty]);
    if (i) places.push([-4, ty - 2]);
  }
  return places.slice(0, count);
}

/** Fuel and oxidizer with calcite: twenty times more from the same coal and ore. Without such a recipe, the ordinary ones. */
export function heavyPropellant(catalog: IGameDataCatalog, { ship, fluxId }: HeavyParts): { fuel: PropellantPart; oxidizer: PropellantPart } {
  const rich = (part: PropellantPart): PropellantPart => {
    const recipe = catalog.getRecipesProducing(part.fluidId).find((candidate) =>
      candidate.ingredients.length === 3 && ingredientOf(candidate, fluxId) && ingredientOf(candidate, part.solidId));
    return recipe ? { ...part, recipe } : part;
  };
  return { fuel: rich(ship.fuel), oxidizer: rich(ship.oxidizer) };
}

type Items = NonNullable<PlacedEntity['items']>;
/** The game does not lower consumption below this share. */
const leastConsumption = 0.2;

/** The simplest modules in the machine slots: `fast` slots get speed, the rest efficiency. `power` is the consumption multiplier. */
export function machineModules(catalog: IGameDataCatalog, { moduleSlots: slots = 0, moduleInventory: inventory }: EntityPrototype, fast: number): { items: Items; speed: number; power: number } {
  if (!slots || inventory === undefined) return { items: [], speed: 1, power: 1 };
  const simplest = (what: string, wanted: (effects: ModuleEffects) => boolean) => {
    const [module] = (catalog.listModules?.() ?? []).filter(({ effects }) => effects.productivity <= 0 && wanted(effects)).sort((a, b) => a.tier - b.tier);
    if (!module) throw new ShipRequestError('SHIP_NO_PROTOTYPE', `The data set has no ${what}`, { what });
    return module;
  };
  const quick = simplest('speed module', ({ speed }) => speed > 0);
  const thrifty = simplest('efficiency module', ({ speed, consumption }) => speed >= 0 && consumption < 0);
  const plan = (name: string, from: number, count: number): Items =>
    count > 0 ? [{ id: { name }, items: { in_inventory: Array.from({ length: count }, (_, index) => ({ inventory, stack: from + index })) } }] : [];
  const rapid = Math.min(fast, slots);
  return {
    items: [...plan(quick.itemId, 0, rapid), ...plan(thrifty.itemId, rapid, slots - rapid)], speed: 1 + rapid * quick.effects.speed,
    power: Math.max(leastConsumption, 1 + rapid * quick.effects.consumption + (slots - rapid) * thrifty.effects.consumption)
  };
}

/** Speed modules in the fuel chemical plants: there is nowhere on the ship to put a second pair of them and hub inserters for it. */
export function fastChemistry(catalog: IGameDataCatalog, { chemicalPlant }: ShipParts): { items: Items; speed: number; extraKW: number } {
  const { items, speed, power } = machineModules(catalog, chemicalPlant, chemicalPlant.moduleSlots ?? 0);
  return { items, speed, extraKW: (power - 1) * (chemicalPlant.electricPowerKW ?? 0) };
}

/**
 * The same production module with modules in the slots: the reactor is enough, because foundries are the ship's largest
 * consumers. `fast` is how many slots of each machine to give to speed; the ports speed up along with it.
 */
export function equipped(catalog: IGameDataCatalog, module: ShipModule, fast = 0): ShipModule {
  const sets = new Map([...module.machineKW ?? []].map(([id, kW]) => [id, { kW, ...machineModules(catalog, catalog.getEntity(id), fast) }]));
  const speed = Math.min(...[...sets.values()].map((set) => set.speed));
  const faster = (ports: ShipModule['inlets']) => ports.map((port) => ({ ...port, perSecond: port.perSecond * speed }));
  return {
    ...module, inlets: faster(module.inlets), outlets: faster(module.outlets),
    averagePowerKW: [...sets.values()].reduce((all, { kW, power }) => all + kW * (power - 1), module.averagePowerKW),
    lay(canvas, tx, ty) {
      const before = new Set(canvas.grid.getEntities().map(({ id }) => id));
      module.lay(canvas, tx, ty);
      for (const entity of canvas.grid.getEntities()) {
        const items = before.has(entity.id) ? undefined : sets.get(entity.prototypeId)?.items;
        if (items?.length) entity.items = items;
      }
    }
  };
}

/** A reactor fuel cell and what it turns into. */
export function reactorItems(catalog: IGameDataCatalog): { fuelId: string; spentId: string } {
  const fuel = discoverNuclearFuel(catalog, selectNuclearParts(catalog).reactor);
  if (!fuel?.spentFuelItemId) throw new ShipRequestError('SHIP_NO_PROTOTYPE', 'The data set has no fuel cell for the reactor', { what: 'reactor fuel' });
  return { fuelId: fuel.fuelItemId, spentId: fuel.spentFuelItemId };
}

/** How many items of each kind travel on the ring; long-handed inserters throw out anything above that. */
export interface RingLimits { oxide: number; carbonic: number; metallic: number; flux: number; cells: number; promethium?: number }
const ringShare = { oxide: 130, metallic: 80, flux: 24, cells: 1 } as const;
/** Lane fill at which the inserters still manage to find room. */
export const ringFill = 0.72;
export const itemsPerLaneTile = 4;

/**
 * Carbonic chunks get the rest of the lane: a flight brings more of them than the cell can process, and in orbit they
 * are scarce, so rockets during stops are made from this stock.
 */
export function ringLimits({ ringTop, ringBottom }: Pick<HeavyRows, 'ringTop' | 'ringBottom'>): RingLimits {
  const lane = 2 * (ringBottom - ringTop + chunkRight - chunkLeft) * itemsPerLaneTile;
  const rest = Object.values(ringShare).reduce((sum, count) => sum + count, 0);
  return { ...ringShare, carbonic: Math.floor((lane * ringFill - rest) / 10) * 10 };
}
/** How much water each tank must hold for magazines, fuel and rockets to run. */
export interface WaterFloors { magazines: number; propellant: number; rockets: number }
export const waterFloors: WaterFloors = { magazines: 400, propellant: 600, rockets: 400 };
/**
 * A ship to Aquilo makes fuel first: it takes little water, and with full tanks the chemistry stands idle. When ammo came
 * first, it kept the water below the chemistry threshold: on test stand 2.1.28 the flight slowed to 80 km/s from 87, and
 * stops where only fuel was missing lasted 1139 and 2285 s.
 */
export const aquiloFloors: WaterFloors = { magazines: 600, propellant: 400, rockets: 600 };
/** Chunks of one kind in the hub: the ones returned by the crusher wait for that same crusher. */
export const chunkStock = 4;

/** Modules affected only by the catalog: both the calculation and the layout use them. */
export interface HeavyModules {
  chain: ShipModule;
  cell: ShipModule;
  strip: NuclearStrip;
  /** Promethium ship only: magazines with steel and railgun shells. */
  edge?: { steel: ShipModule; rail: ShipModule };
}

export function heavyModules(catalog: IGameDataCatalog, stock?: ReadonlyMap<string, number>): HeavyModules {
  const parts = heavyParts(catalog);
  const cell = rocketCell(catalog, { mirrored: true, stockLimit: stock?.get(parts.rocket.itemId) });
  const plates = cell.inlets.reduce((sum, { item, perSecond }) => item === parts.ship.ammo.plateId ? sum + perSecond : sum, 0);
  return {
    cell, strip: nuclearStrip(catalog, { size: 'half' }),
    chain: foundryChain(catalog, { magazinesPerSecond: foundryRate(catalog, plates), platesPerSecond: plates, steelPerSecond: 0, onRing: true, stockLimit: stock?.get(parts.ship.ammo.itemId) })
  };
}

/** Magazines that two foundries manage alongside plates for rockets. */
export function foundryRate(catalog: IGameDataCatalog, plates: number): number {
  const { foundry, castPlate, assembler, ship: { ammo } } = heavyParts(catalog);
  const rate = 2 * (foundry.craftingSpeed ?? 1) / castPlate.craftTimeSec * resultOf(castPlate, ammo.plateId) * (1 + (foundry.baseProductivity ?? 0));
  const limit = 2 * (assembler.craftingSpeed ?? 1) / ammo.recipe.craftTimeSec;
  return Math.min(limit, (rate - plates) / ingredientOf(ammo.recipe, ammo.plateId));
}

/** The belt that reads the contents of the whole ring. */
export const ringReader: ControlBehavior = { circuit_read_hand_contents: true, circuit_contents_read_mode: 2 };
export const whileBelow = (itemId: string, limit: number): ControlBehavior =>
  ({ circuit_enabled: true, circuit_condition: { first_signal: { name: itemId }, constant: limit, comparator: '<' } });
const whileAbove = (itemId: string, limit: number): ControlBehavior =>
  ({ circuit_enabled: true, circuit_condition: { first_signal: { name: itemId }, constant: limit, comparator: '>' } });

export function layHeavyShip(base: ShipParts, catalog: IGameDataCatalog, size: HeavySize): HeavyLayout {
  const parts: ShipParts = { ...base, belt: base.belts.at(-1)! };
  const canvas = new ShipCanvas(catalog, parts);
  const heavy = heavyParts(catalog);
  const modules = heavyModules(catalog, size.stock);
  const bow = heavyBow(catalog, { hullWidth: heavyShipWidth, weapons: size.weapons, collectors: 0 });
  const rows = heavyRows(size, bow.height, parts, modules.strip.height);
  const tunnel = undergroundBeltOf(catalog, parts.belt);

  bow.lay(canvas, heavyFrame.hullLeft, rows.bow);
  const hub = canvas.place(parts.hub, -4, 0, 'N', { hubSettings: { requestMissingMaterials: true }, requestFilters: size.requests });
  for (const [tx, ty] of bayPlaces(size.cargoBays)) canvas.place(parts.bay, tx, ty);

  const ring = layRing(canvas, catalog, size, rows, tunnel);
  layFeed(canvas, heavy, rows, tunnel);
  layHubCrushers(canvas, catalog, size, ring);
  const propellant = heavyPropellant(catalog, heavy);
  layWater(canvas);
  layWaterToStern(canvas);
  const relay = layProduction(canvas, modules, tunnel, () => modules.strip.lay(canvas, innerLeft, stripRow));
  layChemistry(canvas, propellant, heavy.fluxId, (tx) => canvas.tunnel([tx, chainRow + 7], [tx, stripRow - (tx === 5 ? 1 : 2)]));
  canvas.pipes([[6, stripRow - 1], [8, stripRow - 1]]);
  const wired = relay(hub);
  layGates(canvas, heavy, propellant, [hub, ...wired, layHeavyStern(canvas, size, rows, propellant, wired.at(-1)!, waterRowsOf(modules.strip))], aquiloFloors);

  const panels = layPanels(canvas, rows, size.panels);
  const flanks = ring.flankKW;
  const fill = { magazines: bow.fill.magazines + ring.fill.magazines, rockets: bow.fill.rockets + ring.fill.rockets };
  return {
    canvas, tiles: foundation(canvas, rows), hub, rows, bow, strip: modules.strip, panels, fill,
    powerKW: bow.averagePowerKW + flanks + modules.chain.averagePowerKW + modules.cell.averagePowerKW + hubMachinesKW(parts)
  };
}

/** Four crushers, five chemical plants and the inserters outside the modules: most inserters stand idle. */
export const hubMachinesKW = ({ crusher, chemicalPlant }: ShipParts) => 4 * (crusher.electricPowerKW ?? 0) + 5 * (chemicalPlant.electricPowerKW ?? 0) + 100;

/** Rows of the reactor strip in which the heat exchangers take water. */
export const waterRowsOf = (strip: NuclearStrip): number[] => strip.inlets.filter(({ kind }) => kind === 'fluid').map(({ dy }) => dy);

export interface Ring { flankKW: number; fill: HeavyLayout['fill']; at(tx: number, ty: number): PlacedEntity }

/** Sides, the chunk ring and long-handed inserters that throw out the excess. */
export function layRing(
  canvas: ShipCanvas, catalog: IGameDataCatalog, size: HeavySize, { ringTop: top, ringBottom: bottom }: HeavyRows, tunnel: EntityPrototype,
  { width, hullLeft, armLeft, armRight, ammoLeft, ammoRight, chunkLeft: left, chunkRight: right }: HeavyColumns = heavyFrame,
  limits: RingLimits = ringLimits({ ringTop: top, ringBottom: bottom })
): Ring {
  const { parts } = canvas;
  const { promethium } = size;
  const { flankGuns: guns, flankRockets: rockets } = size.weapons;
  const height = flankRows({ ringTop: top, ringBottom: bottom });
  const last = top + height;
  const spec = {
    hullWidth: width, height, guns, rockets, collectors: size.collectors + (promethium?.collectors ?? 0),
    ...(promethium && { collectorFilter: [promethium.itemId], reserved: promethium.collectors })
  };
  const flanks = [
    heavyFlank(catalog, { ...spec, side: 'W' }), heavyFlank(catalog, { ...spec, side: 'E', chunkFlow: 'N' })
  ] as const;
  flanks[0].lay(canvas, hullLeft - 1, top);
  flanks[1].lay(canvas, right, top);
  // Between the bow and the side are the rows where the bow belts shift.
  for (const tx of [ammoLeft, ammoRight]) canvas.belt([[tx, top - jogRows], [tx, top - 1]], 'S');

  canvas.belt([[right - 1, top], [stemB + 2, top]], 'W');
  canvas.place(tunnel, stemB + 1, top, 'W', { undergroundType: 'input' });
  canvas.place(tunnel, stemA - 1, top, 'W', { undergroundType: 'output' });
  canvas.belt([[stemA - 2, top], [left + 1, top]], 'W');
  canvas.belt([[left, last], [left, bottom], [right, bottom], [right, last]]);

  const { melting, fuel, oxidizer } = parts;
  const wanted: ReadonlyArray<readonly [string, number]> = [
    [melting.crushing.chunkId, limits.oxide], [fuel.crushing.chunkId, limits.carbonic], [oxidizer.crushing.chunkId, limits.metallic],
    ...(promethium ? [[promethium.itemId, limits.promethium!] as const] : [])
  ];
  const at = (tx: number, ty: number) => canvas.grid.getEntities().find((entity) => entity.tx === tx && entity.ty === ty)!;
  for (const [arm, chunk, from] of [[armLeft, left, 'E'], [armRight, right, 'W']] as const) {
    let previous = at(chunk, last);
    previous.controlBehavior = ringReader;
    wanted.forEach(([itemId, limit], index) => {
      const dump = canvas.arm(parts.longArm, arm, last + index, from, { inserterFilterItemId: itemId, controlBehavior: whileAbove(itemId, limit) });
      canvas.wire(previous, dump);
      previous = dump;
    });
  }
  canvas.arm(parts.longArm, armLeft, last + wanted.length, 'E', { inserterFilterItemId: reactorItems(catalog).spentId });
  const [west, east] = flanks;
  return {
    flankKW: west.averagePowerKW + east.averagePowerKW,
    fill: { magazines: west.fill.magazines + east.fill.magazines, rockets: west.fill.rockets + east.fill.rockets }, at
  };
}

/**
 * Hub -> two bow belts. `A` carries magazines on both lanes. `B` carries rockets on the left, magazines on the right. An
 * inserter placing across a belt fills the far lane, along it the right one; a side-loading belt fills the near one.
 */
export function layFeed(canvas: ShipCanvas, heavy: HeavyParts, { ringTop }: HeavyRows, tunnel: EntityPrototype): void {
  const { bulkArm, ammo } = canvas.parts;
  for (const tx of [-2, -1, stemA, stemB, 2, 3]) canvas.arm(bulkArm, tx, -1, 'S', { inserterFilterItemId: ammo.itemId });
  for (const tx of [-4, -3]) canvas.arm(bulkArm, tx, -1, 'S', { inserterFilterItemId: heavy.rocket.itemId });

  canvas.belt([[-2, -2], [stemA, -2]], 'N');
  canvas.place(tunnel, stemA, -3, 'N', { undergroundType: 'input' });
  canvas.place(tunnel, stemA, -5, 'N', { undergroundType: 'output' });
  const jog = ringTop - 1;
  if (jog < -5) canvas.belt([[stemA, -6], [stemA, jog], [stemA - 1, jog], [stemA - 1, jog - 1]], 'N');

  canvas.belt([[-3, -2], [-3, -2]], 'W');
  canvas.belt([[-4, -2], [-4, feedTop], [stemA, feedTop]]);
  canvas.belt([[3, -2], [stemB, -2], [stemB, jog - 1], [stemB - 1, jog - 1]], 'N');
}

/** Ore and coal crushers next to the hub and the inserters that put calcite and reactor fuel cells on the ring. */
export function layHubCrushers(canvas: ShipCanvas, catalog: IGameDataCatalog, size: HeavySize, ring: Ring, column = chunkLeft, fluxLimit: number = ringShare.flux): void {
  const { parts } = canvas;
  const { crusher, bulkArm, fastArm, longArm } = parts;
  const lay = (ty: number, { chunkId, productId, recipe }: CrushingPart) => {
    canvas.place(crusher, -8, ty, 'E', { recipeId: recipe.id });
    canvas.arm(fastArm, innerLeft, ty, 'W', { inserterFilterItemId: chunkId, controlBehavior: hubBelow(chunkId, chunkStock) });
    // The inserter carries both the product and the returned chunk: with a full stock the crusher simply waits.
    canvas.arm(bulkArm, -5, ty, 'W', { controlBehavior: hubBelow(productId, size.stock.get(productId)!) });
    canvas.arm(fastArm, -5, ty + 1, 'E', { inserterFilterItemId: chunkId });
  };
  lay(2, parts.oxidizer.crushing);
  lay(4, parts.fuel.crushing);

  const { fluxId } = heavyParts(catalog);
  const { fuelId } = reactorItems(catalog);
  const flux = canvas.arm(fastArm, -5, 6, 'E', { inserterFilterItemId: fluxId, controlBehavior: whileBelow(fluxId, fluxLimit) });
  canvas.belt([[-6, 6], [column + 1, 6]]);
  // A long-handed inserter reaches the hub across a free tile, because the adjacent one is taken by calcite.
  const cells = canvas.arm(longArm, -6, 7, 'E', { inserterFilterItemId: fuelId, controlBehavior: whileBelow(fuelId, ringShare.cells) });
  canvas.belt([[-8, 7], [column + 1, 7]]);
  const reader = ring.at(column, 8);
  reader.controlBehavior = ringReader;
  canvas.wire(reader, cells);
  canvas.wire(cells, flux);
}

/**
 * An ice crusher that feeds the chemistry by direct insertion: ice takes up neither the hub nor its inserters. The chunk
 * the crusher returns goes around its own two-tile loop, and the inserter from the ring waits while the loop is empty.
 */
export function layIceCrusher(canvas: ShipCanvas, tx: number, ty: number, side: 'W' | 'E', melters: ReadonlyArray<'N' | 'S'>): void {
  const { crusher, fastArm, melting } = canvas.parts;
  const { crushing, solidId } = melting;
  const inward = side === 'W' ? 1 : -1;
  const from = side === 'W' ? 'E' : 'W';
  canvas.place(crusher, tx, ty, 'N', { recipeId: crushing.recipe.id });
  const chunk = { inserterFilterItemId: crushing.chunkId };
  const outer = side === 'W' ? tx - 1 : tx + crusher.baseWidth;
  const arms = side === 'W' ? tx + crusher.baseWidth : tx - 1;
  const loop = side === 'W' ? ty : ty + 1;
  const river = canvas.arm(fastArm, outer, ty + 1, side, { ...chunk, controlBehavior: whileBelow(crushing.chunkId, 1) });
  canvas.arm(fastArm, arms, loop, side, chunk);
  canvas.arm(fastArm, arms, loop + 1, from, chunk);
  let previous = river;
  for (const row of [loop, loop + 1]) {
    const tile = canvas.place(canvas.parts.belt, arms + inward, row, 'S', { controlBehavior: { circuit_read_hand_contents: true, circuit_contents_read_mode: 1 } });
    canvas.wire(previous, tile);
    previous = tile;
  }
  for (const melter of melters) canvas.arm(fastArm, tx, melter === 'N' ? ty - 1 : ty + crusher.baseHeight, melter === 'N' ? 'S' : 'N', { inserterFilterItemId: solidId });
}

/** Ice -> water: two melting chemical plants left of the ammo belt, one next to the hub on the right, and pipes between them. `right` puts the right one elsewhere. */
export function layWater(canvas: ShipCanvas, right?: () => void): void {
  const { chemicalPlant, melting } = canvas.parts;
  const recipe = { recipeId: melting.recipe.id };
  canvas.place(chemicalPlant, innerLeft, 10, 'W', recipe);
  layIceCrusher(canvas, innerLeft + 1, 14, 'W', ['N', 'S']);
  canvas.place(chemicalPlant, innerLeft, 18, 'S', recipe);
  canvas.pipes([[-7, 17], [-6, 17]]);
  canvas.tunnel([-6, 16], [-6, 13]);
  canvas.pipes([[-6, 12]]);
  canvas.tunnel([-5, 12], [0, 12]);

  if (!right) {
    canvas.place(chemicalPlant, 5, 2, 'W', recipe);
    layIceCrusher(canvas, 6, 6, 'E', ['N']);
    canvas.pipes([[innerRight, 4], [innerRight, 5]]);
    canvas.tunnel([innerRight, 6], [innerRight, 11]);
  }
  canvas.pipes([[innerRight, 12]]);
  canvas.tunnel([7, 12], [2, 12]);
  // A column of pipes between the chemical plants: water to both plants and the rocket cell.
  canvas.pipes([[1, plantRow], [1, cellRow - 1]]);

  right?.();
  canvas.tunnel([innerRight, 13], [innerRight, cellRow + 6]);
  canvas.tunnel([innerRight, cellRow + 7], [innerRight, chainRow + 6]);
}

/** Under the foundries, to the water tanks next to the reactor. */
function layWaterToStern(canvas: ShipCanvas): void {
  canvas.pipes([[innerRight, chainRow + 7]]);
  canvas.tunnel([innerRight - 1, chainRow + 7], [2, chainRow + 7]);
  canvas.pipes([[1, chainRow + 7], [1, stripRow - 1]]);
}

/** Fuel and oxidizer: both plants take everything straight from the hub, the pipes pass the production underground. `onward` leads them further from the foundries. */
export function layChemistry(canvas: ShipCanvas, { fuel, oxidizer }: ReturnType<typeof heavyPropellant>, fluxId: string, onward: (tx: number) => void, items?: PlacedEntity['items']): void {
  const { chemicalPlant, fastArm } = canvas.parts;
  const plant = (part: PropellantPart, tx: number, dir: 'E' | 'W') => {
    canvas.place(chemicalPlant, tx, plantRow, dir, { recipeId: part.recipe.id, ...(items && { items }) });
    const solids = part.recipe.ingredients.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId);
    solids.forEach((itemId, index) => canvas.arm(fastArm, tx + index, plantRow - 1, 'N', { inserterFilterItemId: itemId }));
  };
  if (!ingredientOf(fuel.recipe, fluxId) || !ingredientOf(oxidizer.recipe, fluxId)) throw new ShipRequestError('SHIP_NO_PROTOTYPE', 'The data set has no rich thruster fuel', { what: 'rich thruster fuel' });
  plant(fuel, -2, 'E');
  plant(oxidizer, 2, 'W');

  canvas.pipes([[-3, plantRow], [-3, 13]]);
  canvas.tunnel([-2, 13], [4, 13]);
  canvas.pipes([[5, 13]]);
  canvas.tunnel([5, 14], [5, cellRow + 6]);
  canvas.tunnel([5, cellRow + 7], [5, chainRow + 6]);
  onward(5);

  canvas.pipes([[5, plantRow + 2], [6, plantRow + 2]]);
  canvas.tunnel([6, 12], [6, cellRow + 6]);
  canvas.tunnel([6, cellRow + 7], [6, chainRow + 6]);
  onward(6);
}

/** The cell, the chain and the ammo belt into the hub. Returns the chain of buildings over which the wire reaches from the hub to the tanks. */
export function layProduction(canvas: ShipCanvas, { cell, chain }: Pick<HeavyModules, 'cell' | 'chain'>, tunnel: EntityPrototype, layRest?: () => void): (hub: PlacedEntity) => readonly PlacedEntity[] {
  const { bulkArm, ammo } = canvas.parts;
  cell.lay(canvas, innerRight + 1 - cell.width, cellRow);
  chain.lay(canvas, innerLeft, chainRow);
  layRest?.();

  const trunk = -4;
  // Magazines of both assembling machines: west, up and side-loaded onto the left lane. Plates go the opposite way, on the right.
  const [first, second] = chain.outlets.filter(({ item }) => item === ammo.itemId).map(({ dx }) => innerLeft + dx) as [number, number];
  const plates = chain.outlets.find(({ item }) => item === ammo.plateId)!;
  canvas.belt([[second, chainRow - 1], [first, chainRow - 1], [first, chainRow - 3], [trunk - 1, chainRow - 3]]);
  const exit = innerLeft + plates.dx;
  canvas.place(tunnel, exit, chainRow - 2, 'N', { undergroundType: 'output' });
  canvas.belt([[exit, chainRow - 3], [trunk + 1, chainRow - 3]], 'W');
  canvas.belt([[trunk, chainRow - 3], [trunk, plantRow]]);
  const rocketId = cell.outlets[0]!.item!;
  canvas.arm(bulkArm, trunk, plantRow - 1, 'S', { inserterFilterItemId: ammo.itemId, moreInserterFilters: [rocketId] });
  const at = (tx: number, ty: number) => canvas.grid.getEntities().find((entity) => entity.tx === tx && entity.ty === ty)!;
  const relays = [at(trunk, 11), at(trunk, 19), at(4, chainRow - 3), at(innerLeft + chain.width - 3, chainRow + 5)];
  return (hub) => {
    relays.forEach((relay, index) => canvas.wire(relays[index - 1] ?? hub, relay));
    return relays;
  };
}

/** An inserter and a machine are within wire reach up to this many tiles between centers. */
const wireReach = 8.5;

/**
 * Water goes to the reactor first: without steam the collectors stop, and without their ice there is no water either. So
 * the rest of production runs only when the tanks have a reserve; `limits` say who goes first. Magazines and rockets
 * share water: magazines run short of it, and rockets of carbonic chunks, which the ring does not hold for long.
 */
export function layGates(canvas: ShipCanvas, { melting, castPlate, ore, carbonic, coal }: HeavyParts, { fuel, oxidizer }: ReturnType<typeof heavyPropellant>, wired: readonly PlacedEntity[], limits: WaterFloors = waterFloors): void {
  const { waterId } = canvas.parts.melting;
  const floors = new Map<string, number>([
    ...[fuel, oxidizer].flatMap(({ recipe, crushing }) => [recipe.id, crushing.recipe.id]).map((id) => [id, limits.propellant] as const),
    ...[melting, castPlate, ore.recipe].map(({ id }) => [id, limits.magazines] as const),
    ...[carbonic.recipe, coal].map(({ id }) => [id, limits.rockets] as const)
  ]);
  const centre = ({ prototypeId, tx, ty, dir }: PlacedEntity) => {
    const { width, height } = getEntityFootprint(canvas.catalog.getEntity(prototypeId), dir);
    return [tx + width / 2, ty + height / 2] as const;
  };
  const distance = (a: PlacedEntity, b: PlacedEntity) => {
    const [[ax, ay], [bx, by]] = [centre(a), centre(b)];
    return (ax - bx) ** 2 + (ay - by) ** 2;
  };
  const network = [...wired];
  const waiting = canvas.grid.getEntities().filter(({ recipeId }) => recipeId !== undefined && floors.has(recipeId));
  while (waiting.length) {
    let best = { machine: 0, to: network[0]!, far: Infinity };
    waiting.forEach((machine, index) => {
      for (const to of network) {
        const far = distance(machine, to);
        if (far < best.far) best = { machine: index, to, far };
      }
    });
    if (best.far > wireReach ** 2) throw new Error('Ship layout: a machine is out of reach of the water wire');
    const [machine] = waiting.splice(best.machine, 1);
    machine!.controlBehavior = {
      circuit_enabled: true, circuit_condition: { first_signal: { type: 'fluid', name: waterId }, constant: floors.get(machine!.recipeId!)!, comparator: '>' }
    };
    canvas.wire(best.to, machine!);
    network.push(machine!);
  }
}

/** Solar panels in every free spot inside the ring: there is foundation there anyway. If short of `wanted`, also near the stern. */
export function layPanels(canvas: ShipCanvas, { ringTop, ringBottom, last }: HeavyRows, wanted: number, frame: HeavyColumns = heavyFrame): number {
  const { panel } = canvas.parts;
  let placed = 0;
  const scan = (left: number, right: number, top: number, bottom: number, most: number) => {
    for (let ty = top; ty + panel.baseHeight - 1 <= bottom; ty++) {
      for (let tx = left; tx + panel.baseWidth - 1 <= right && placed < most; tx++) {
        if (!canvas.free(panel, tx, ty)) continue;
        canvas.place(panel, tx, ty);
        placed++;
      }
    }
  };
  scan(frame.innerLeft, frame.innerRight, ringTop + 1, ringBottom - 1, Infinity);
  scan(frame.hullLeft, frame.hullRight, ringBottom + 1, last - canvas.parts.thruster.baseHeight - 2, wanted);
  return placed;
}

/**
 * Foundation: from the bow to the bottom row of the ring across the full width, except the outermost tiles where the
 * long-handed inserters throw out the excess; below that, from the first to the last building of a row. Rows where only
 * the low thrusters end are not filled: the exhaust of the tall ones is there.
 */
export function foundation(canvas: ShipCanvas, { bow, ringBottom, last }: HeavyRows, { hullLeft, hullRight, armLeft, armRight }: HeavyColumns = heavyFrame): Point[] {
  const { parts } = canvas;
  const entities = canvas.grid.getEntities();
  const overboard = new Set(entities.filter(({ prototypeId, tx }) => prototypeId === parts.longArm.id && (tx === armLeft || tx === armRight))
    .filter(({ tx, dir }) => (tx === armLeft) === (dir === 'E')).map(({ tx, ty }) => tileKey(tx === armLeft ? hullLeft : hullRight, ty)));
  const tiles = new Map<string, Point>();
  const spans = new Map<number, [number, number]>();
  for (let ty = bow; ty <= ringBottom; ty++) spans.set(ty, [hullLeft, hullRight]);
  for (const entity of entities) {
    for (const [tx, ty] of canvas.groundTiles(entity)) {
      tiles.set(tileKey(tx, ty), [tx, ty]);
      if (ty <= ringBottom) continue;
      const span = spans.get(ty);
      spans.set(ty, span ? [Math.min(span[0], tx), Math.max(span[1], tx)] : [tx, tx]);
    }
  }
  for (const [ty, [from, to]] of spans) {
    if (ty > last - 2) continue;
    for (let tx = from; tx <= to; tx++) if (!overboard.has(tileKey(tx, ty))) tiles.set(tileKey(tx, ty), [tx, ty]);
  }
  return [...tiles.values()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

