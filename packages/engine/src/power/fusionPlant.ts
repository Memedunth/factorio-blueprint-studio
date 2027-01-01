import type { BeltTier, CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getActiveFluidPorts } from '../grid/fluidGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { flowLines, plainWords } from '../naming/playerNames.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import {
  electricPeakMW, fusionPlan, fusionRates, reactorNeighbours, reactorStrip, selectFusionParts
} from './fusionModel.js';
import type { FusionPlan, FusionPlantData, FusionRates } from './fusionModel.js';
import { placePowerPoles } from './powerPoles.js';
import type { GridTile, PoleZone } from './powerPoles.js';
import { findFastInserter } from '../stamps/heatedRow.js';
import { catalogOnSurface } from '../surfaces/surfaceCatalog.js';
import { heatWithTower } from './heatedAnnex.js';
import { powerSurface, requirePlaceable } from './powerSurface.js';
import { PowerRequestError, powerEpsilon, selectFluidPipe, selectFuelInserter, steamPoleCandidates } from './steamModel.js';

export interface FusionPlantRequest {
  /** Megawatts the plant gives the grid after its own reactors, cooling machines and arms. */
  powerMW: number;
  /** Numbers of the fusion pair from the dataset (`fusionPlantData` of `@fbs/data`). */
  data: FusionPlantData;
  /** Belt of the fuel line. Defaults to `yellow`: a reactor burns one cell in minutes. */
  fuelBeltTier?: BeltTier;
  poleId?: string;
  /** Surface the plant stands on: every building must be allowed there; where they freeze, a heating tower keeps them warm. */
  surfaceId?: string;
  /** Fuel of that tower. Defaults to the first the catalog has for it. */
  heatingFuelItemId?: string;
  inserterId?: string;
  /** Largest array the planner tries. Defaults to 32 reactors. */
  maxReactors?: number;
}

export interface FusionPlant {
  blueprint: ReturnType<typeof withBlockPorts<WiredBlueprint>>;
  /** The request: megawatts to the grid. */
  powerMW: number;
  plan: FusionPlan;
  rates: FusionRates;
  reactorId: string;
  generatorId: string;
  coolerId: string;
  coolingRecipeId: string;
  poleId: string;
  fuelItemId: string;
  /** Coolant the closed loop must be filled with once before the first start; the blueprint carries no fluid. */
  coolantFluidId: string;
  hotCoolantFluidId: string;
  /** Fuel of the heating tower on a surface where buildings freeze. */
  heatingFuel?: { itemId: string; ratePerSecond: number };
  /** Warnings about what is assumed and not modelled; the description repeats them. */
  issues: ValidationIssue[];
}

/** One entity of the layout before the frame is shifted to non-negative tiles. */
interface Piece {
  prototypeId: string;
  tx: number;
  ty: number;
  dir: CardinalDir;
  recipeId?: string;
  undergroundType?: 'input' | 'output';
  /** Index of the pole zone the entity belongs to. */
  zone?: number;
}

/**
 * A fusion plant: reactors in a two-row brick for the neighbour bonus, an arm of generators on the free side of each
 * reactor, the coolant loop closed by cooling machines on the west edge, fuel by belt and arm from the east edge.
 *
 * An arm stands on the reactor's first plasma connection of the free side. Generators zigzag one tile: each takes plasma
 * from the pass-through outlet of the one before it (plasma does not go through pipes), and each returns its hot coolant
 * through the one outlet the next generator leaves open, into a pipe column on that side. The columns meet in a collector
 * row past the longest arm, which runs to the cooling machines. Their cold coolant goes into the first reactor of each
 * row, and the reactors of a row pass it on through their shared sides.
 */
export function buildFusionPlant(request: FusionPlantRequest, catalog: IGameDataCatalog): FusionPlant {
  const { powerMW, data } = request;
  if (!(Number.isFinite(powerMW) && powerMW > 0)) throw new PowerRequestError('POWER_INVALID_REQUEST', `powerMW must be a positive number, got ${powerMW}`);
  const parts = selectFusionParts(catalog, data);
  const rates = fusionRates(catalog, data, parts);
  const { reactor, generator, cooler, coolingRecipe } = parts;
  const tier = request.fuelBeltTier ?? 'yellow';
  const pipe = selectFluidPipe(catalog);
  if (!pipe) throw new PowerRequestError('POWER_PUMP_UNSUITABLE', 'Catalog has no fluid pipe');
  const inserter = selectFuelInserter(catalog, rates.fuelPerReactor, request.inserterId);
  const inserterMW = electricPeakMW(inserter);
  checkShapes(reactor, generator, data);

  const surface = powerSurface(catalog, request.surfaceId);
  // The arm of the heating tower draws from the same grid.
  const heatingMW = surface?.requiresHeating ? electricPeakMW(findFastInserter(catalog)) : 0;
  const maxReactors = request.maxReactors ?? 32;
  let chosen: { plan: FusionPlan; count: number } | undefined;
  for (let count = 1; count <= maxReactors && !chosen; count++) {
    const neighbours = reactorNeighbours(reactor, data, reactorStrip(reactor, count).map((slot) => ({ ...slot, dir: 'N' as const })));
    const plan = fusionPlan(data, rates, neighbours, powerMW + heatingMW, inserterMW);
    if (plan.grossMW <= plan.capacityMW + powerEpsilon) chosen = { plan, count };
  }
  if (!chosen) {
    throw new PowerRequestError('POWER_PLANT_TOO_LARGE', `${powerMW} MW needs more than ${maxReactors} ${reactor.id}`);
  }
  const plan = { ...chosen.plan, selfMW: chosen.plan.selfMW + heatingMW, netMW: chosen.plan.netMW - heatingMW };

  const failures: string[] = [];
  const layouts = steamPoleCandidates(catalog, request.poleId).flatMap((pole) => {
    const layout = layPlant({ plan, data, catalog, pole, pipe, inserter, tier, reactor, generator, cooler, coolingRecipeId: coolingRecipe.id, rates });
    if (typeof layout !== 'string') return [layout];
    failures.push(`${pole.id}: ${layout}`);
    return [];
  });
  const [layout] = layouts.sort((a, b) => a.poles - b.poles || (a.pole.id < b.pole.id ? -1 : 1));
  if (!layout) throw new PowerRequestError('POWER_POLE_UNSUITABLE', failures.join('; '));

  const id = `fusion-${Number(powerMW.toFixed(3))}mw`;
  const issues: ValidationIssue[] = [{
    code: 'FUSION_COOLANT_FILL', severity: 'warning', blockId: id,
    message: `The coolant loop is closed and starts empty: pour ${data.reactor.coolantFluidId} into it once before the first start`
  }, {
    code: 'POWER_BOOTSTRAP', severity: 'warning', blockId: id,
    message: `Each ${reactor.id} draws ${rates.reactorInputMW} MW to make plasma: the plant starts on a grid that already has power`
  }, {
    code: 'FUSION_FUEL_RATE', severity: 'warning', blockId: id,
    message: `Fuel is planned at ${Number((1 / rates.fuelPerReactor).toFixed(1))} s per ${parts.fuelItemId} for a reactor at full rate: fuel follows the plasma made, the neighbour bonus adds none (Factorio 2.1.25 stand)`
  }];
  requirePlaceable(surface, layout.grid.getEntities(), catalog, true);
  const { width, height } = layout.grid.getBounds();
  const label = `Fusion power ${Number(powerMW.toFixed(3))} MW`;
  const plain: WiredBlueprint = {
    id, label, width, height, entities: [...layout.grid.getEntities()], inputs: layout.inputs, outputs: [], powerConnections: layout.connections
  };
  const heated = surface?.requiresHeating ? heatWithTower(plain, layout.pole.id, request.heatingFuelItemId, catalogOnSurface(catalog, surface), {
    error: (reason, message) => new PowerRequestError(reason === 'heat' ? 'POWER_SURFACE_FREEZES' : 'POWER_POLE_UNSUITABLE', message),
    // From about 300 MW the plasma and coolant pipes of the reactor rows enclose tiles no heat pipe can enter.
    advice: 'build several smaller plants on one grid', startCode: 'POWER_HEAT_START'
  }) : undefined;
  issues.push(...heated?.issues ?? []);
  return {
    blueprint: withBlockPorts<WiredBlueprint>({
      ...(heated?.blueprint ?? plain),
      description: plainWords([
        ...flowLines({ bring: (heated?.blueprint ?? plain).inputs, get: `${Number(powerMW.toFixed(3))} MW` }),
        `${plan.reactors} × ${reactor.id} (+${plan.neighbours.map((n) => 100 * data.reactor.neighbourBonus * n).join('/')}%), ${plan.generators} × ${generator.id}, ${plan.coolers} × ${cooler.id} on ${coolingRecipe.id}.`,
        `${Number(plan.netMW.toFixed(3))} MW to the grid of ${Number(plan.grossMW.toFixed(3))} MW generated; the plant takes ${Number(plan.selfMW.toFixed(3))} MW. Plasma ${Number(plan.plasmaPerSecond.toFixed(4))}/s, coolant ${Number(plan.coolantPerSecond.toFixed(4))}/s around the loop, ${parts.fuelItemId} ${Number(plan.fuelPerSecond.toFixed(6))}/s.`,
        ...issues.map(({ message }) => `${message}.`)
      ].join('\n'), catalog)
    }, catalog),
    powerMW, plan, rates, reactorId: reactor.id, generatorId: generator.id, coolerId: cooler.id, coolingRecipeId: coolingRecipe.id,
    poleId: layout.pole.id, fuelItemId: parts.fuelItemId, coolantFluidId: data.reactor.coolantFluidId,
    hotCoolantFluidId: data.generator.hotCoolantFluidId, ...(heated && { heatingFuel: heated.fuel }), issues
  };
}

/**
 * The geometry the layout relies on, checked against the data instead of assumed: plasma connections on the reactor's
 * far sides, an even reactor width for the half-reactor shift, a generator whose plasma inlets sit at its corners below,
 * whose pass-through outlet sits in its top middle and whose coolant outlets sit at its top corners.
 */
function checkShapes(reactor: EntityPrototype, generator: EntityPrototype, data: FusionPlantData): void {
  const has = (list: readonly { dx: number; dy: number; side: CardinalDir; flow: string }[], dx: number, dy: number, side: CardinalDir, flow?: string) =>
    list.some((connection) => connection.dx === dx && connection.dy === dy && connection.side === side && (!flow || connection.flow === flow));
  const { baseWidth: gw, baseHeight: gh } = generator;
  const fits = reactor.baseWidth % 2 === 0 && has(data.reactor.plasmaConnections, 1, 0, 'N')
    && has(data.reactor.plasmaConnections, 1, reactor.baseHeight - 1, 'S')
    && has(data.reactor.coolantConnections, 0, 1, 'W') && gw === 3
    && has(data.generator.plasmaConnections, 0, gh - 1, 'S', 'input') && has(data.generator.plasmaConnections, gw - 1, gh - 1, 'S', 'input')
    && has(data.generator.plasmaConnections, 1, 0, 'N', 'output')
    && has(data.generator.coolantConnections, 0, 0, 'N') && has(data.generator.coolantConnections, gw - 1, 0, 'N');
  if (!fits) throw new PowerRequestError('FUSION_SHAPE_UNSUPPORTED', `${reactor.id} and ${generator.id} do not have the connections this layout uses`);
}

interface PlantLayout {
  grid: TileGrid;
  pole: EntityPrototype;
  poles: number;
  connections: Array<[number, number]>;
  inputs: PortSpec[];
}

function layPlant(args: {
  plan: FusionPlan; data: FusionPlantData; catalog: IGameDataCatalog; pole: EntityPrototype; pipe: EntityPrototype;
  inserter: EntityPrototype; tier: BeltTier; reactor: EntityPrototype; generator: EntityPrototype; cooler: EntityPrototype;
  coolingRecipeId: string; rates: FusionRates;
}): PlantLayout | string {
  const { plan, catalog, pole, pipe, inserter, tier, reactor, generator, cooler, coolingRecipeId } = args;
  const beltId = catalog.getBeltEntityId(tier);
  const undergroundId = catalog.getUndergroundBeltEntityId(tier);
  const { baseWidth: rw, baseHeight: rh } = reactor;
  const { baseWidth: gw, baseHeight: gh } = generator;
  if ((catalog.getEntity(undergroundId).maxUndergroundDistance ?? 0) < gw + 1) return `${undergroundId} cannot pass below a ${generator.id}`;
  const slots = reactorStrip(reactor, plan.reactors);
  const pieces: Piece[] = [];
  const zones: Array<{ tiles: GridTile[]; reactor: number }> = [];

  // Generators per arm: as even as possible, the first arms take the remainder.
  const arms = slots.map((_, index) => Math.floor(plan.generators / slots.length) + Number(index < plan.generators % slots.length));
  const longest = (row: 0 | 1) => Math.max(0, ...slots.flatMap((slot, index) => (slot.row === row ? [arms[index]!] : [])));
  /** Rows above a top reactor in its own frame: the collector stands one row past the longest arm. */
  const collector = (row: 0 | 1) => -gh * longest(row) - 1;
  // Frame of a top reactor: rows −1, −2… above it. A far-row reactor mirrors it below.
  const place = (slot: (typeof slots)[number], piece: Omit<Piece, 'tx' | 'ty'> & { dx: number; dy: number; height?: number }, zone?: number) => {
    const height = piece.height ?? 1;
    const ty = slot.row === 0 ? slot.ty + piece.dy : slot.ty + rh - 1 - (piece.dy + height - 1);
    const dir = slot.row === 0 ? piece.dir : ({ N: 'S', S: 'N', E: 'E', W: 'W' } as const)[piece.dir];
    pieces.push({
      prototypeId: piece.prototypeId, tx: slot.tx + piece.dx, ty, dir,
      ...(piece.undergroundType && { undergroundType: piece.undergroundType }), ...(zone !== undefined && { zone })
    });
  };

  for (const [index, slot] of slots.entries()) {
    // One pole zone for the reactor, its arm and the first generator, one for each further generator: a zone's poles
    // chain within wire reach, and the zones join afterwards over free tiles.
    const armTiles: GridTile[] = [];
    const zone = zones.push({ tiles: armTiles, reactor: index }) - 1;
    pieces.push({ prototypeId: reactor.id, tx: slot.tx, ty: slot.ty, dir: 'N', zone });
    // Fuel: the arm next to the reactor's first column takes cells from the exit of a tunnel under the first generator.
    place(slot, { prototypeId: inserter.id, dx: 0, dy: -1, dir: 'N' }, zone);
    place(slot, { prototypeId: undergroundId, dx: 0, dy: -2, dir: 'W', undergroundType: 'output' });
    place(slot, { prototypeId: undergroundId, dx: gw + 1, dy: -2, dir: 'W', undergroundType: 'input' });
    for (let dx = gw + 2; dx < rw; dx++) place(slot, { prototypeId: beltId, dx, dy: -2, dir: 'W' });
    const count = arms[index]!;
    const top = collector(slot.row);
    for (let g = 0; g < count; g++) {
      const dy = -gh * (g + 1);
      const left = g % 2 === 0;
      place(slot, { prototypeId: generator.id, dx: left ? 1 : 2, dy, dir: 'N', height: gh }, g === 0 ? zone : zones.push({ tiles: armTiles, reactor: index }) - 1);
      // The outlet the next generator leaves open: its column on the left, past its right edge on the right.
      place(slot, { prototypeId: pipe.id, dx: left ? 1 : gw + 1, dy: dy - 1, dir: 'N' });
    }
    if (count > 0) for (let dy = -gh - 1; dy >= top; dy--) place(slot, { prototypeId: pipe.id, dx: 0, dy, dir: 'N' });
    if (count > 1) for (let dy = -2 * gh - 1; dy >= top; dy--) place(slot, { prototypeId: pipe.id, dx: rw - 1, dy, dir: 'N' });
    // Pole tiles: every tile of the arm's six columns from the reactor out to the collector; occupied ones drop out.
    for (let dy = -1; dy > top; dy--) {
      for (let dx = 0; dx < rw; dx++) {
        const ty = slot.row === 0 ? slot.ty + dy : slot.ty + rh - 1 - dy;
        armTiles.push({ tx: slot.tx + dx, ty });
      }
    }
  }

  // Collectors: each row's arms meet one row past the longest arm. The cooling machines stand west of the brick.
  const rowsPresent = ([0, 1] as const).filter((row) => slots.some((slot) => slot.row === row));
  const collectorRow = (row: 0 | 1) => (row === 0 ? collector(0) : slots.find((slot) => slot.row === 1)!.ty + rh - 1 - collector(1));
  const eastOf = (row: 0 | 1) => Math.max(...slots.filter((slot) => slot.row === row).map(({ tx }) => tx + rw - 1));
  const coolerSize = getEntityFootprint(cooler, 'E');
  const recipe = catalog.getRecipe(coolingRecipeId);
  const ports = getActiveFluidPorts(cooler, recipe, 'E');
  const intake = ports.find(({ role }) => role === 'input');
  const outlet = ports.find(({ role }) => role === 'output');
  if (!intake || !outlet || intake.side !== 'W' || outlet.side !== 'E') return `${cooler.id} turned east does not take coolant on its west side and give it on its east side`;
  const coldTrunk = -2;
  const coolerLeft = coldTrunk - 1 - coolerSize.width;
  const hotTrunk = coolerLeft - 2;
  const firstCooler = collectorRow(0) + 2;
  const coolerRows = Array.from({ length: plan.coolers }, (_, index) => firstCooler + index * coolerSize.height);
  const lastCoolerRow = coolerRows.at(-1)! + coolerSize.height - 1;
  const coolantRows = rowsPresent.map((row) => {
    const first = slots.find((slot) => slot.row === row)!;
    return first.ty + args.data.reactor.coolantConnections.find(({ side }) => side === 'W')!.dy;
  });
  const coldEnd = Math.max(lastCoolerRow, ...coolantRows);
  if (rowsPresent.includes(1) && coldEnd >= collectorRow(1) - 1) return `${plan.coolers} × ${cooler.id} do not fit between the collectors`;
  const coolerZone = zones.push({ tiles: [], reactor: -1 }) - 1;
  for (const ty of coolerRows) {
    pieces.push({ prototypeId: cooler.id, tx: coolerLeft, ty, dir: 'E', recipeId: coolingRecipeId, zone: coolerZone });
    pieces.push({ prototypeId: pipe.id, tx: coolerLeft - 1, ty: ty + intake.dy, dir: 'N' });
    pieces.push({ prototypeId: pipe.id, tx: coolerLeft + coolerSize.width, ty: ty + outlet.dy, dir: 'N' });
    for (let dy = 0; dy < coolerSize.height; dy++) {
      for (const tx of [coolerLeft - 1, coolerLeft + coolerSize.width]) zones[coolerZone]!.tiles.push({ tx, ty: ty + dy });
    }
  }
  const hotEnd = rowsPresent.includes(1) ? collectorRow(1) : lastCoolerRow;
  for (let ty = collectorRow(0); ty <= hotEnd; ty++) pieces.push({ prototypeId: pipe.id, tx: hotTrunk, ty, dir: 'N' });
  for (let ty = Math.min(firstCooler, ...coolantRows); ty <= coldEnd; ty++) pieces.push({ prototypeId: pipe.id, tx: coldTrunk, ty, dir: 'N' });
  for (const [index, row] of rowsPresent.entries()) {
    const first = slots.find((slot) => slot.row === row)!;
    for (let tx = coldTrunk + 1; tx < first.tx; tx++) pieces.push({ prototypeId: pipe.id, tx, ty: coolantRows[index]!, dir: 'N' });
    const collectorTy = collectorRow(row);
    for (let tx = hotTrunk + 1; tx <= eastOf(row); tx++) {
      if (!pieces.some((piece) => piece.tx === tx && piece.ty === collectorTy)) pieces.push({ prototypeId: pipe.id, tx, ty: collectorTy, dir: 'N' });
    }
  }

  // Fuel lines run to the east edge; each is a port.
  const east = Math.max(...pieces.map((piece) => piece.tx + getEntityFootprint(catalog.getEntity(piece.prototypeId), piece.dir).width - 1));
  const fuelRows = rowsPresent.map((row) => {
    const slot = slots.find((candidate) => candidate.row === row)!;
    return slot.row === 0 ? slot.ty - 2 : slot.ty + rh + 1;
  });
  for (const [index, row] of rowsPresent.entries()) {
    for (let tx = eastOf(row) + 1; tx <= east; tx++) pieces.push({ prototypeId: beltId, tx, ty: fuelRows[index]!, dir: 'W' });
  }

  // Shift to non-negative tiles and place.
  const left = Math.min(...pieces.map(({ tx }) => tx));
  const topRow = Math.min(...pieces.map(({ ty }) => ty));
  const grid = new TileGrid(catalog);
  const powered = zones.map((): PlacedEntity[] => []);
  for (const piece of pieces) {
    const entity = grid.place({
      prototypeId: piece.prototypeId, tx: piece.tx - left, ty: piece.ty - topRow, dir: piece.dir,
      ...(piece.recipeId && { recipeId: piece.recipeId }), ...(piece.undergroundType && { undergroundType: piece.undergroundType })
    });
    if (piece.zone !== undefined) powered[piece.zone]!.push(entity);
  }
  const { width, height } = grid.getBounds();
  const poleZones: PoleZone[] = zones.map(({ tiles }, index) => ({
    tiles: tiles.map(({ tx, ty }) => ({ tx: tx - left, ty: ty - topRow })), powered: powered[index]!
  }));
  const poles = placePowerPoles(pole, poleZones, grid, catalog, width, height);
  if (typeof poles === 'string') return poles;
  const reactorsInRow = (row: 0 | 1) => slots.filter((slot) => slot.row === row).length;
  const inputs: PortSpec[] = rowsPresent.map((row, index) => ({
    id: `fusion-in-fuel-${index + 1}`, itemId: argsFuel(args), isFluid: false, laneCount: 1, side: 'right',
    offsetTile: fuelRows[index]! - topRow, ratePerSec: plan.fuelPerSecond * reactorsInRow(row) / plan.reactors
  }));
  return { grid, pole, poles: poles.count, connections: poles.connections, inputs };
}

/** The fuel item of the plan's catalog (`selectFusionParts`). */
function argsFuel(args: { catalog: IGameDataCatalog; data: FusionPlantData }): string {
  return selectFusionParts(args.catalog, args.data).fuelItemId;
}
