import type { EntityPrototype, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { isBelt } from '../../grid/entityRoles.js';
import { hubBelow, ShipCanvas } from '../shipCanvas.js';
import type { Point } from '../shipCanvas.js';
import { shipParts, undergroundBeltOf } from '../shipParts.js';
import type { ShipParts } from '../shipParts.js';
import { ShipRequestError } from '../types.js';
import { layChunkStore, storeHeight, storeWidth } from './chunkStore.js';
import { heavyColumns } from './contract.js';
import { heavyBow } from './heavyBow.js';
import { foundryChain, heavyParts } from './foundryChain.js';
import type { HeavyParts } from './foundryChain.js';
import {
  chainRow, equipped, fastChemistry, foundation, heavyFrame, heavyModules, heavyPropellant, hubMachinesKW, itemsPerLaneTile, jogRows, layChemistry, layGates, layHubCrushers,
  layIceCrusher, layPanels, layProduction, layRing, layWater, plantRow, reactorItems, ringFill, ringReader, stemA, stemB, waterRowsOf, whileBelow
} from './heavyLayout.js';
import type { HeavyLayout, HeavyModules, HeavyRows, HeavySize, Ring, RingLimits } from './heavyLayout.js';
import { layHeavyStern, sternRows } from './heavyStern.js';
import { nuclearStrip } from './nuclearStrip.js';
import { railCell } from './railCell.js';

/**
 * The ship for promethium: a ship to Aquilo on a wider hull, with a second foundry with steel and railgun ammo between its
 * foundries and reactor. Cable and explosives for the ammo are brought along: carbonic chunks per loop are barely enough
 * for rockets.
 *
 * Everything inside stands where it did in the narrower ship, so two tiles remain to the ring on each side: an inserter
 * takes from the ring and drops onto one belt tile that the module inserter takes from. New modules keep to the ring
 * itself. It also carries cable and explosives to the ammo, and finished ammo with magazines of the second foundry to the
 * hub: inserters from inside drop onto the outer lane, while collector chunks ride the inner one.
 */
export const edgeShipWidth = 32;
export const edgeFrame = heavyColumns(edgeShipWidth);
const { chunkLeft, chunkRight, innerLeft, innerRight } = edgeFrame;

/** Rows of the block between the Aquilo foundries and the reactor. */
const steelRow = chainRow + 12;
const railRow = steelRow + 12;
const stripRow = railRow + 10;
const dumpRows = 5;
export const edgeFlankRows = ({ ringTop, ringBottom }: Pick<HeavyRows, 'ringTop' | 'ringBottom'>): number => ringBottom - dumpRows - ringTop;

/** Ammo assembling machines: as many as one steel foundry feeds. */
const railAssemblers = 6;
export const maxEdgeTanks = 10;

export type EdgeModules = HeavyModules & Required<Pick<HeavyModules, 'edge'>>;

export function edgeModules(catalog: IGameDataCatalog, stock?: ReadonlyMap<string, number>): EdgeModules {
  const { ship: { ammo }, rail } = heavyParts(catalog);
  const cell = equipped(catalog, railCell(catalog, { assemblers: railAssemblers, stockLimit: stock?.get(rail.itemId) }), 1);
  const steel = cell.inlets.find(({ item }) => item === heavyParts(catalog).steelId)!.perSecond;
  const base = heavyModules(catalog, stock);
  return {
    chain: equipped(catalog, base.chain), cell: equipped(catalog, base.cell), strip: nuclearStrip(catalog, { size: 'full' }),
    edge: {
      rail: cell,
      steel: equipped(catalog, foundryChain(catalog, { magazinesPerSecond: 0.9, platesPerSecond: 0, steelPerSecond: steel, stockLimit: stock?.get(ammo.itemId) }))
    }
  };
}

/**
 * The game places bays only at even distances from the hub, so all offsets are even. There are two bays right of the ammo
 * belts and one on the left; the first rows are narrower because of the ammo feed. The left row touches the rest only from
 * eight bays; there are no smaller ships beyond the edge: supplies alone take more.
 */
export function edgeBays(count: number): Point[] {
  const places: Point[] = [];
  for (let i = 0; places.length < count; i++) {
    const ty = -2 - 4 * i;
    places.push([-8, ty], [i < 3 ? 4 : 2, ty]);
    if (i) places.push([-4, ty - 4]);
    if (i > 2) places.push([6, ty]);
  }
  return places.slice(0, count);
}

export function edgeRows({ cargoBays, propellantTanks, waterTanks, promethium }: Pick<HeavySize, 'cargoBays' | 'propellantTanks' | 'waterTanks' | 'promethium'>, bowHeight: number, parts: ShipParts, stripHeight: number): HeavyRows {
  const ringTop = Math.min(-feedRows - 1, ...edgeBays(cargoBays).map(([, ty]) => ty - 1)) - storeHeight(promethium?.storeRows ?? 0);
  const tank = parts.tank.baseHeight;
  const ringBottom = stripRow + Math.max(stripHeight, tank * propellantTanks + sternRows.pump, tank * waterTanks);
  return {
    bow: ringTop - jogRows - bowHeight, ringTop, ringBottom, plants: plantRow, cell: chainRow - 11, chain: chainRow, strip: stripRow,
    last: ringBottom + sternRows.rail + 2 + parts.thruster.baseHeight
  };
}

/**
 * Inserters throw promethium beyond its share overboard. Stand, 80,000 km: with a share of 60 and one inserter at the hub,
 * 0.45 chunks per second arrived, while twice as many are caught near the turnaround, and of 958 caught 542 remained.
 */
const ringShare = { oxide: 150, flux: 40, cells: 1, promethium: 120 } as const;
/** Cable and explosives on the way from the hub to the ammo. An inserter at the ammo does not take everything from a moving ring: 200 cables were too few (stand). */
const cableOnRing = 360;
const blastOnRing = 60;

/** Metallic chunks get the larger part of the rest: in flight more are caught than the foundries keep up with, and in orbits there are few. */
export function edgeRingLimits({ ringTop, ringBottom }: Pick<HeavyRows, 'ringTop' | 'ringBottom'>): Required<RingLimits> {
  const lane = 2 * (ringBottom - ringTop + chunkRight - chunkLeft) * itemsPerLaneTile;
  const rest = Object.values(ringShare).reduce((sum, count) => sum + count, 0);
  const metallic = Math.floor((lane * ringFill - rest) * 0.6 / 10) * 10;
  return { ...ringShare, metallic, carbonic: Math.floor((lane * ringFill - rest - metallic) / 10) * 10 };
}

/** Rows above the hub taken by the ammo feed. */
const feedRows = 8;
/** Hub inserters for magazines: on `A` for the whole bow, on `B` for the sides. */
export const feedHands = { bow: 4, flanks: 2 } as const;

/**
 * The bow ammo belt is the next in speed after the rest of the ship. Stand 2.1.28, 60,000 km, level 8: after the
 * turnaround the ship flies into oncoming asteroids 21 % faster, a 15 magazines per second lane could not keep up, the bow
 * corners stayed empty for 3–4 minutes, and in one trip out of 24 two tiles were lost.
 */
export function feedBelt(catalog: IGameDataCatalog): EntityPrototype {
  const usual = shipParts(catalog).belts.at(-1)!.beltCapacity ?? 0;
  const faster = (catalog.listEntities?.() ?? []).filter((entity) => isBelt(entity) && (entity.beltCapacity ?? 0) > usual);
  if (!faster.length) throw new ShipRequestError('SHIP_NO_PROTOTYPE', 'The data set has no belt fast enough for the bow', { what: 'transport belt' });
  return faster.reduce((best, entity) => entity.beltCapacity! < best.beltCapacity! ? entity : best);
}

/**
 * Hub → two bow belts. `A`: magazines on the left, railgun ammo on the right; `B`: rockets on the left, magazines on the
 * right. An inserter puts ammo on the straight start of `A`: at the turn it would put it on the left, onto the magazines,
 * and a long-handed inserter one tile further gives only 0.95 ammo per second, and the railguns starved (stand 2.1.28).
 * Magazines join `A` from the side, so they take only the left lane. Rockets pass `A` over its underground section.
 * Already above the feed both belts shift left.
 */
function layEdgeFeed(ship: ShipCanvas, catalog: IGameDataCatalog, heavy: HeavyParts, { ringTop }: HeavyRows, storeRows: number): void {
  const belt = feedBelt(catalog);
  // The same canvas, only with another belt.
  const canvas: ShipCanvas = Object.create(ship, { parts: { value: { ...ship.parts, belt } } });
  const tunnel = undergroundBeltOf(catalog, belt);
  const { bulkArm, ammo } = canvas.parts;
  const [a, b] = [stemA + 1, stemB + 1];
  const arms: Array<readonly [string, number]> = [
    [heavy.rocket.itemId, a - feedHands.bow - 1], ...Array.from({ length: feedHands.bow }, (_, i) => [ammo.itemId, a - feedHands.bow + i] as const),
    [heavy.rail.itemId, a], ...Array.from({ length: feedHands.flanks }, (_, i) => [ammo.itemId, b + i] as const)
  ];
  for (const [itemId, tx] of arms) canvas.arm(bulkArm, tx, -1, 'S', { inserterFilterItemId: itemId });

  const jog = ringTop - 1;
  canvas.belt([[a, -2], [a, -3]], 'N');
  canvas.belt([[a - feedHands.bow, -2], [a - 1, -2], [a - 1, -3]], 'E');
  canvas.place(tunnel, a, -4, 'N', { undergroundType: 'input' });
  canvas.place(tunnel, a, -6, 'N', { undergroundType: 'output' });
  // Under the promethium store both belts run underground.
  const climb = (from: readonly Point[], stem: number) => {
    if (!storeRows) return canvas.belt([...from, [stem, ringTop]], 'N');
    const [below, above] = [ringTop + storeHeight(storeRows), ringTop + 1];
    canvas.belt([...from, [stem, below + 1]], 'N');
    canvas.place(tunnel, stem, below, 'N', { undergroundType: 'input' });
    canvas.place(tunnel, stem, above, 'N', { undergroundType: 'output' });
    canvas.belt([[stem, ringTop], [stem, ringTop]], 'N');
  };
  climb([[a, -7], [stemA, -7]], stemA);
  canvas.belt([[stemA, jog], [stemA - 1, jog], [stemA - 1, jog - 1]], 'N');

  canvas.belt([[a - feedHands.bow - 1, -2], [a - feedHands.bow - 1, -5], [a, -5]]);
  climb([[b + feedHands.flanks - 1, -2], [b, -2], [b, -8], [stemB, -8]], stemB);
  canvas.belt([[stemB, jog], [stemB, jog - 1], [stemB - 1, jog - 1]], 'N');
}

export function layEdgeShip(base: ShipParts, catalog: IGameDataCatalog, size: HeavySize): HeavyLayout {
  const parts: ShipParts = { ...base, belt: base.belts.at(-1)! };
  const canvas = new ShipCanvas(catalog, parts);
  const heavy = heavyParts(catalog);
  const modules = edgeModules(catalog, size.stock);
  const bow = heavyBow(catalog, { hullWidth: edgeShipWidth, weapons: size.weapons, collectors: 0, belt: feedBelt(catalog), cornerRailguns: true });
  const rows = edgeRows(size, bow.height, parts, modules.strip.height);
  const tunnel = undergroundBeltOf(catalog, parts.belt);

  bow.lay(canvas, edgeFrame.hullLeft, rows.bow);
  const hub = canvas.place(parts.hub, -4, 0, 'N', { hubSettings: { requestMissingMaterials: true }, requestFilters: size.requests });
  for (const [tx, ty] of edgeBays(size.cargoBays)) canvas.place(parts.bay, tx, ty);

  const ring = layRing(canvas, catalog, size, rows, tunnel, edgeFrame, edgeRingLimits(rows));
  layEdgeFeed(canvas, catalog, heavy, rows, size.promethium?.storeRows ?? 0);
  layHubCrushers(canvas, catalog, size, ring, chunkLeft, ringShare.flux);
  layHubBelts(canvas, catalog, size, ring);
  if (size.promethium?.storeRows) layStore(canvas, catalog, size.promethium, rows, hub, tunnel);
  const propellant = heavyPropellant(catalog, heavy);
  const chemistry = fastChemistry(catalog, parts);
  layWater(canvas, () => layLowMelter(canvas));
  const relay = layProduction(canvas, modules, tunnel, () => modules.strip.lay(canvas, heavyFrame.innerLeft, stripRow));
  layBlock(canvas, catalog, modules.edge);
  layChemistry(canvas, propellant, heavy.fluxId, (tx) => {
    canvas.tunnel([tx, chainRow + 7], [tx, steelRow + 4]);
    canvas.tunnel([tx, steelRow + 5], [tx, railRow - 2]);
    canvas.tunnel([tx, railRow - 1], [tx, railRow + 6]);
    canvas.tunnel([tx, railRow + 7], [tx, stripRow - (tx === 5 ? 1 : 2)]);
    if (tx !== 5) canvas.pipes([[tx, stripRow - 1], [8, stripRow - 1]]);
  }, chemistry.items);
  layBridges(canvas, catalog);
  const wired = layRelays(canvas, relay(hub));
  layGates(canvas, heavy, propellant, [hub, ...wired, layHeavyStern(canvas, size, rows, propellant, wired.at(-1)!, waterRowsOf(modules.strip))]);

  const panels = layPanels(canvas, rows, size.panels, edgeFrame);
  const { chain, cell, strip, edge: { steel, rail } } = modules;
  const production = [chain, cell, steel, rail].reduce((sum, { averagePowerKW }) => sum + averagePowerKW, 0);
  return {
    canvas, tiles: foundation(canvas, rows, edgeFrame), hub, rows, bow, strip, panels,
    fill: { magazines: bow.fill.magazines + ring.fill.magazines, rockets: bow.fill.rockets + ring.fill.rockets, railRounds: bow.fill.railRounds },
    powerKW: bow.averagePowerKW + ring.flankKW + production + hubMachinesKW(parts) + 2 * chemistry.extraKW
  };
}

const promethiumRows = [5, 6] as const;

/**
 * The hub and ring additions beyond what the narrower ship has, all on the right because there are no free hub rows on the
 * left: explosives and cable onto the ring, ammo with magazines and promethium into the hub.
 */
function layHubBelts(canvas: ShipCanvas, catalog: IGameDataCatalog, { promethium }: HeavySize, ring: Ring): void {
  const { bulkArm, fastArm, ammo } = canvas.parts;
  const { rail, explosivesId } = heavyParts(catalog);
  const last = innerRight - 1;
  for (const [ty, arm, itemId, most] of [[2, fastArm, explosivesId, blastOnRing], [3, bulkArm, rail.cableId, cableOnRing]] as const) {
    const gate = canvas.arm(arm, 4, ty, 'W', { inserterFilterItemId: itemId, controlBehavior: whileBelow(itemId, most) });
    canvas.belt([[5, ty], [last, ty]], 'E');
    canvas.arm(arm, innerRight, ty, 'W', { inserterFilterItemId: itemId });
    const reader = ring.at(chunkRight, ty);
    reader.controlBehavior = ringReader;
    canvas.wire(reader, gate);
  }
  canvas.arm(bulkArm, innerRight, 4, 'E', { inserterFilterItemId: ammo.itemId, moreInserterFilters: [rail.itemId] });
  canvas.belt([[last, 4], [5, 4]], 'W');
  canvas.arm(bulkArm, 4, 4, 'E');
  if (!promethium || promethium.storeRows) return;
  // A full hold stops the inserters at the ring: promethium does not hinder ammo on the shared belt. There are two inserters: one misses every other chunk.
  for (const ty of promethiumRows) canvas.arm(fastArm, innerRight, ty, 'E', { inserterFilterItemId: promethium.itemId, controlBehavior: hubBelow(promethium.itemId, promethium.hold) });
  canvas.belt([[last, promethiumRows.at(-1)!], [last, promethiumRows[0]]], 'N');
}

/**
 * Promethium: ring → underground store under the bow → hub. An inserter at the hub lets chunks in while it has fewer than
 * `hold`, then the belt stops and the store fills. At home the hub is unloaded and the store drains into it by itself.
 * There are three inserters at the ring, and they drop onto both lanes: the upper onto the right, the lower onto the left.
 */
function layStore(canvas: ShipCanvas, catalog: IGameDataCatalog, { itemId, hold, storeRows }: NonNullable<HeavySize['promethium']>, { ringTop }: HeavyRows, hub: PlacedEntity, tunnel: EntityPrototype): void {
  const { bulkArm, fastArm } = canvas.parts;
  const top = ringTop + 2;
  layChunkStore(canvas, catalog, innerLeft, top, storeRows);
  const side = innerLeft + storeWidth;
  const last = innerRight - 1;
  for (const ty of [top - 1, top, top + 1]) canvas.arm(fastArm, innerRight, ty, 'E', { inserterFilterItemId: itemId });
  canvas.belt([[last, top + 1], [last, top], [side + 1, top]], 'W');
  canvas.belt([[last, top - 1], [side + 1, top - 1], [side + 1, top - 1]], 'S');

  // Down the rightmost column, past the bays, and at the hub under its three belts.
  const bottom = top + storeRows;
  const row = promethiumRows[1];
  canvas.belt([[side, bottom - 1], [side, bottom], [innerRight, bottom], [innerRight, 0], [last, 0], [last, 0]], 'S');
  canvas.place(tunnel, last, 1, 'S', { undergroundType: 'input' });
  canvas.place(tunnel, last, row - 1, 'S', { undergroundType: 'output' });
  canvas.belt([[last, row], [5, row]], 'W');
  canvas.arm(bulkArm, 4, row, 'E', { inserterFilterItemId: itemId, controlBehavior: hubBelow(itemId, hold) });
  const reader = canvas.grid.getEntities().find(({ tx, ty }) => tx === 5 && ty === row)!;
  reader.controlBehavior = ringReader;
  canvas.wire(hub, reader);
}

/** The ice melting the narrower ship has right of the hub stands under the foundries. */
function layLowMelter(canvas: ShipCanvas): void {
  const { chemicalPlant, melting } = canvas.parts;
  const top = chainRow + 9;
  canvas.place(chemicalPlant, 7, top, 'W', { recipeId: melting.recipe.id });
  layIceCrusher(canvas, 8, top + 4, 'E', ['N']);
  canvas.pipes([[innerRight, top + 2], [innerRight, chainRow + 7], [8, chainRow + 7]]);
}

/**
 * The second foundry and ammo. Steel and cable meet on the near ammo belt: an inserter puts cable along, that is on the
 * right, steel comes from the side and lands on the left. Explosives on the far one also need the left lane: an inserter
 * puts them across a southbound belt, and the lane does not change further.
 */
function layBlock(canvas: ShipCanvas, catalog: IGameDataCatalog, { steel, rail }: EdgeModules['edge']): void {
  const { fastArm, bulkArm, ammo } = canvas.parts;
  const { fluxId, explosivesId, rail: { itemId: roundId, cableId } } = heavyParts(catalog);
  steel.lay(canvas, innerLeft, steelRow);
  canvas.belt([[innerLeft + 1, steelRow - 1], [innerLeft + 1, steelRow - 1]], 'W');
  canvas.arm(bulkArm, innerLeft, steelRow - 1, 'E', { inserterFilterItemId: ammo.itemId });
  // The foundry's calcite comes from the ring, as for the first one.
  const flux = steel.inlets.find(({ item }) => item === fluxId)!;
  canvas.arm(fastArm, innerLeft, steelRow + flux.dy, 'W', { inserterFilterItemId: fluxId });
  canvas.belt([[innerLeft + 1, steelRow + flux.dy], [innerLeft + flux.dx - 1, steelRow + flux.dy]], 'E');

  const left = -8;
  const [near, far] = [railRow + 4, railRow + 5];
  rail.lay(canvas, left, railRow);
  const out = innerLeft + steel.width;
  canvas.belt([[out, railRow - 2], [out, railRow - 1], [left - 1, railRow - 1], [left - 1, near - 1]], 'S');
  canvas.arm(bulkArm, innerLeft, near, 'W', { inserterFilterItemId: cableId });
  canvas.belt([[innerLeft + 1, near], [left - 1, near]], 'E');
  canvas.arm(fastArm, left + rail.width, far, 'W', { inserterFilterItemId: roundId });
  canvas.arm(fastArm, innerLeft, far + 1, 'W', { inserterFilterItemId: explosivesId });
  canvas.belt([[innerLeft + 1, far + 1], [innerLeft + 1, far + 2], [left - 1, far + 2], [left - 1, far]], 'E');

  canvas.tunnel([8, chainRow + 8], [8, steelRow + 4]);
  canvas.tunnel([8, steelRow + 5], [8, railRow - 2]);
  canvas.tunnel([8, railRow - 1], [8, railRow + 6]);
  canvas.pipes([[8, stripRow - 3]]);
  canvas.tunnel([7, stripRow - 3], [2, stripRow - 3]);
  canvas.pipes([[1, stripRow - 3], [1, stripRow - 1]]);
}

/** A belt tile and an inserter where the narrower ship's inserter would take straight from the ring; the reactor returns empty cells the same way. */
function layBridges(canvas: ShipCanvas, catalog: IGameDataCatalog): void {
  const { fastArm } = canvas.parts;
  const { spentId } = reactorItems(catalog);
  const reach = [fastArm.id, canvas.parts.bulkArm.id];
  const arms = canvas.grid.getEntities().filter(({ prototypeId }) => reach.includes(prototypeId));
  for (const { tx, ty, dir, inserterFilterItemId } of arms) {
    if (!inserterFilterItemId) continue;
    if (tx === heavyFrame.innerLeft && dir === 'W' && canvas.free(canvas.parts.belt, tx - 1, ty)) {
      canvas.belt([[tx - 1, ty], [tx - 1, ty]], 'E');
      canvas.arm(fastArm, tx - 2, ty, 'W', { inserterFilterItemId });
    } else if (tx === heavyFrame.innerLeft && inserterFilterItemId === spentId) canvas.belt([[tx - 1, ty], [tx - 2, ty]], 'W');
    else if (tx === heavyFrame.innerRight && dir === 'E' && canvas.free(canvas.parts.belt, tx + 1, ty)) {
      canvas.belt([[tx + 1, ty], [tx + 1, ty]], 'W');
      canvas.arm(fastArm, tx + 2, ty, 'E', { inserterFilterItemId });
    }
  }
}

/** Cable from the foundries to the tanks: separate belt tiles where there is nothing nearby to connect. */
const relayTiles: readonly Point[] = [[4, steelRow], [7, steelRow + 8]];

function layRelays(canvas: ShipCanvas, wired: readonly PlacedEntity[]): PlacedEntity[] {
  const at = (tx: number, ty: number) => canvas.grid.getEntities().find((entity) => entity.tx === tx && entity.ty === ty)!;
  for (const [tx, ty] of relayTiles) canvas.belt([[tx, ty], [tx, ty]], 'S');
  const all = [...wired];
  for (const next of [...relayTiles.map((tile) => at(...tile)), at(7, railRow + 4)]) {
    canvas.wire(all.at(-1)!, next);
    all.push(next);
  }
  return all;
}
