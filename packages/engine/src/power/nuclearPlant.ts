import type { BeltTier, CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { flowLines, plainWords } from '../naming/playerNames.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import {
  discoverNuclearFuel, nuclearRates, rotatedHeatConnections, selectNuclearParts, selectReactorGrid
} from './nuclearModel.js';
import type { NuclearParts, NuclearRates, ReactorGridPlan } from './nuclearModel.js';
import { analyseNuclearPlant } from './nuclearValidation.js';
import { placePowerPoles } from './powerPoles.js';
import type { GridTile, PoleZone } from './powerPoles.js';
import { powerSurface, requirePlaceable, requirePumpedFluid } from './powerSurface.js';
import {
  PowerRequestError, powerEpsilon, rotatedBoxes, rotatedWaterTile, selectFuelInserter, steamPoleCandidates
} from './steamModel.js';

export interface NuclearPlantRequest {
  /**
   * Net electric power the plant delivers to the network besides its own fuel/spent-fuel inserters, MW.
   * The smallest reactor grid (1x1, 1x2, 1x3, or 2xN), exchanger count, and turbine count covering it are placed.
   */
  powerMW: number;
  /** Tier of the fuel-in and spent-fuel-out belts. */
  beltTier: BeltTier;
  /** Defaults to the nuclear fuel cell discovered from the reactor technology. */
  fuelItemId?: string;
  /** Defaults to the spent fuel cell discovered from the reprocessing technology. */
  spentFuelItemId?: string;
  reactorId?: string;
  heatPipeId?: string;
  exchangerId?: string;
  turbineId?: string;
  pumpId?: string;
  /** Defaults to the slowest reach-1 electric inserter that carries a reactor's fuel rate. */
  inserterId?: string;
  /** Defaults to the one-tile electric pole that needs the fewest poles. */
  poleId?: string;
  /** Surface the plant stands on: its lakes must give the water and every building must be allowed there. */
  surfaceId?: string;
}

export interface NuclearPlant {
  blueprint: ReturnType<typeof withBlockPorts<WiredBlueprint>>;
  reactorId: string;
  heatPipeId: string;
  exchangerId: string;
  turbineId: string;
  pumpId: string;
  inserterId: string;
  poleId: string;
  reactorLayout: { rows: number; columns: number; count: number; thermalMW: number };
  exchangerCount: number;
  turbineCount: number;
  pumpCount: number;
  plannedMW: number;
  /** Peak draw of the plant's own fuel and spent-fuel inserters, carried on top of `plannedMW`. */
  ownUseMW: number;
  /** Net electric capacity delivered by the plant's generators within reactor and exchanger thermal bounds. */
  capacityMW: number;
  /** Continuous reactor fuel consumption at 100% burn rate (independent of electric load). */
  fuel: { itemId: string; ratePerSecond: number };
  /** Continuous spent-fuel output rate (= fuel burn rate). */
  spentFuel: { itemId: string; ratePerSecond: number };
  /** Cold-fluid consumption at plannedMW + ownUseMW (1:10 water:steam ratio in Factorio 2.0/2.1.25). */
  water: { fluidId: string; ratePerSecond: number };
  /** Minimum steady-state temperature across all heat exchangers under full planned load, °C. */
  minExchangerTempC: number;
  /** Tiles that must be water, relative to blueprint top-left: one per offshore pump, beyond the east edge. */
  waterTiles: Array<{ tx: number; ty: number }>;
  /** Warnings about unmodelled assumptions; repeated in the blueprint description. */
  issues: ValidationIssue[];
}

interface WingPlan {
  exchangerTotal: number;
  turbineTotal: number;
  stripExchangers: number[];
  stripTurbines: number[];
  exchangerCols: number;
  turbineCols: number;
}

interface BuiltNuclearLayout {
  grid: TileGrid;
  pole: EntityPrototype;
  poleCount: number;
  width: number;
  height: number;
  fuelPortX: number;
  spentPortX: number;
  waterTiles: Array<{ tx: number; ty: number }>;
  powerConnections: Array<[number, number]>;
}

const stripPitch = 7;
const directions = ['N', 'E', 'S', 'W'] as const satisfies readonly CardinalDir[];

/** Splits `total` evenly across `buckets`, giving earlier buckets +1 for any remainder. */
function distribute(total: number, buckets: number): number[] {
  return Array.from({ length: buckets }, (_, index) => Math.floor(total / buckets) + Number(index < total % buckets));
}

function makeWingPlan(exchangerTotal: number, turbineTotal: number, strips: number): WingPlan {
  const stripExchangers = distribute(exchangerTotal, strips);
  const stripTurbines = distribute(turbineTotal, strips);
  return {
    exchangerTotal,
    turbineTotal,
    stripExchangers,
    stripTurbines,
    exchangerCols: Math.max(1, ...stripExchangers.map((count) => Math.ceil(count / 2))),
    turbineCols: Math.max(1, ...stripTurbines.map((count) => Math.ceil(count / 2)))
  };
}

/**
 * Builds a deterministic Factorio 2.0/2.1.25 nuclear power plant for any positive `powerMW`:
 * - 1x1 (40 MW), 1x2 (160 MW), 1x3 (280 MW): vertical single-column core, west fuel/spent belts, east 7-tile strips.
 * - 2xN (320N - 160 MW): vertical 2-column core, west+east fuel/spent belts joined by a bottom U-turn (1 North fuel-in
 *   port, 1 South spent-fuel-out port), 2-wide strip heat trunks + adaptive vertical heat bus, 1-tile air gap between
 *   outermost exchangers and vertical steam bridges, East shore offshore pumps.
 */
export function buildNuclearPlant(request: NuclearPlantRequest, catalog: IGameDataCatalog): NuclearPlant {
  const { powerMW, beltTier } = request;
  if (!(Number.isFinite(powerMW) && powerMW > 0)) {
    throw new PowerRequestError('POWER_INVALID_REQUEST', `powerMW must be a positive number, got ${powerMW}`);
  }

  const parts = selectNuclearParts(catalog, {
    reactorId: request.reactorId,
    heatPipeId: request.heatPipeId,
    exchangerId: request.exchangerId,
    turbineId: request.turbineId,
    pumpId: request.pumpId
  });
  const surface = powerSurface(catalog, request.surfaceId);
  requirePumpedFluid(surface, parts.exchanger.powerSource.inputFluidId!);
  const discovered = discoverNuclearFuel(catalog, parts.reactor);
  const fuelItemId = request.fuelItemId ?? discovered?.fuelItemId;
  if (!fuelItemId) {
    throw new PowerRequestError('POWER_FUEL_UNSUITABLE', 'Catalog names no reactor fuel cell and the request gives none');
  }
  const spentFuelItemId = request.spentFuelItemId ?? discovered?.spentFuelItemId;
  if (!spentFuelItemId) {
    throw new PowerRequestError('POWER_FUEL_UNSUITABLE', 'Catalog names no spent reactor fuel item and the request gives none');
  }

  const rates = nuclearRates(catalog, parts, fuelItemId);
  const exchangerElectricMW = rates.exchangerMW * rates.electricShare;
  const inserter = selectFuelInserter(catalog, rates.fuelPerReactor, request.inserterId);
  const beltId = catalog.getBeltEntityId(beltTier);
  const undergroundBeltId = catalog.getUndergroundBeltEntityId(beltTier);
  const armMW = (inserter.electricPowerKW ?? 0) / 1000;

  // Fixed-point sizing: each reactor uses 2 electric inserters (fuel-in and spent-fuel-out) fed by the plant itself.
  let reactorPlan: ReactorGridPlan = selectReactorGrid(powerMW * 1000, parts.reactor.powerSource);
  for (let previous = -1; reactorPlan.count !== previous;) {
    previous = reactorPlan.count;
    const ownUseMW = reactorPlan.count * 2 * armMW;
    const neededThermalKW = (powerMW + ownUseMW) / rates.electricShare * 1000;
    reactorPlan = selectReactorGrid(neededThermalKW, parts.reactor.powerSource);
  }

  const ownUseMW = reactorPlan.count * 2 * armMW;
  const grossMW = powerMW + ownUseMW;
  const totalFuelRate = reactorPlan.count * rates.fuelPerReactor;
  const beltThroughput = catalog.getBeltThroughput(beltTier);
  if (totalFuelRate > beltThroughput + powerEpsilon) {
    throw new PowerRequestError('POWER_BELT_TOO_SLOW',
      `${reactorPlan.count} × ${parts.reactor.id} burn ${totalFuelRate.toFixed(4)} ${fuelItemId}/s, a ${beltTier} belt carries ${beltThroughput}`);
  }

  // Size wings so independent west/east steam segments always satisfy grossMW cleanly.
  const hasWestWing = reactorPlan.columns === 2;
  let westWing: WingPlan | undefined;
  let eastWing: WingPlan;
  if (!hasWestWing) {
    const exchangerTotal = Math.ceil(grossMW / exchangerElectricMW - powerEpsilon);
    const turbineTotal = Math.ceil(grossMW / rates.turbineMW - powerEpsilon);
    eastWing = makeWingPlan(exchangerTotal, turbineTotal, reactorPlan.rows);
  } else {
    const halfTarget = grossMW / 2;
    const westHx = Math.ceil(halfTarget / exchangerElectricMW - powerEpsilon);
    const westTurb = Math.ceil(halfTarget / rates.turbineMW - powerEpsilon);
    const westDeliv = Math.min(westHx * exchangerElectricMW, westTurb * rates.turbineMW);
    const eastTarget = Math.max(0, grossMW - westDeliv);
    const eastHx = Math.ceil(eastTarget / exchangerElectricMW - powerEpsilon);
    const eastTurb = Math.ceil(eastTarget / rates.turbineMW - powerEpsilon);
    westWing = makeWingPlan(westHx, westTurb, reactorPlan.rows);
    eastWing = makeWingPlan(eastHx, eastTurb, reactorPlan.rows);
  }

  const exchangerCount = (westWing?.exchangerTotal ?? 0) + eastWing.exchangerTotal;
  const turbineCount = (westWing?.turbineTotal ?? 0) + eastWing.turbineTotal;
  const pumpCount = Math.ceil(exchangerCount / rates.exchangersPerPump - powerEpsilon);

  const failures: string[] = [];
  const candidates = steamPoleCandidates(catalog, request.poleId).flatMap((pole) => {
    const layout = layNuclearPlant({
      parts,
      rates,
      reactorPlan,
      westWing,
      eastWing,
      pumpCount,
      inserter,
      beltId,
      undergroundBeltId,
      pole,
      catalog
    });
    if (typeof layout !== 'string') return [layout];
    failures.push(`${pole.id}: ${layout}`);
    return [];
  });
  const [layout] = candidates.sort((a, b) => a.poleCount - b.poleCount || (a.pole.id < b.pole.id ? -1 : 1));
  if (!layout) {
    if (failures.some((msg) => msg.includes('fluid segment limit'))) {
      throw new PowerRequestError('POWER_FLUID_SEGMENT', failures[0]!);
    }
    throw new PowerRequestError('POWER_POLE_UNSUITABLE', failures.join('; '));
  }

  const id = 'nuclear-plant';
  const westCap = westWing ? Math.min(westWing.exchangerTotal * exchangerElectricMW, westWing.turbineTotal * rates.turbineMW) : 0;
  const eastCap = Math.min(eastWing.exchangerTotal * exchangerElectricMW, eastWing.turbineTotal * rates.turbineMW);
  const capacityMW = Math.min(reactorPlan.thermalMW * rates.electricShare, westCap + eastCap);
  const waterFluid = parts.exchanger.powerSource.inputFluidId!;
  const waterPerSecond = grossMW / rates.electricShare / rates.exchangerMW * rates.exchangerWaterPerSecond;

  const inputs: PortSpec[] = [{
    id: `${id}-in-${fuelItemId}-1`,
    itemId: fuelItemId,
    isFluid: false,
    laneCount: 2,
    side: 'top',
    offsetTile: layout.fuelPortX,
    ratePerSec: totalFuelRate
  }];
  const outputs: PortSpec[] = [{
    id: `${id}-out-${spentFuelItemId}-1`,
    itemId: spentFuelItemId,
    isFluid: false,
    laneCount: 2,
    side: 'bottom',
    offsetTile: layout.spentPortX,
    ratePerSec: totalFuelRate
  }];

  const issues: ValidationIssue[] = [{
    code: 'POWER_SHORE',
    severity: 'warning',
    blockId: id,
    message: `Every ${parts.pump.id} must stand on the shore with ${waterFluid} east of it; the map is not checked`
  }, {
    code: 'POWER_BOOTSTRAP',
    severity: 'warning',
    blockId: id,
    message: `${inserter.id} arms draw from the plant itself and reactors must warm from 15°C to ${parts.exchanger.heat.minWorkingTemperature ?? 500}°C: start on a powered network or hand-load initial ${fuelItemId}`
  }, {
    code: 'POWER_CONTINUOUS_BURN',
    severity: 'warning',
    blockId: id,
    message: `Reactors burn ${totalFuelRate.toFixed(4)} ${fuelItemId}/s continuously regardless of electric load (no circuit throttling)`
  }];
  if (discovered && fuelItemId !== discovered.fuelItemId) {
    issues.push({
      code: 'POWER_FUEL_CATEGORY',
      severity: 'warning',
      blockId: id,
      message: `The catalog does not list item fuel categories: verify that ${parts.reactor.id} accepts ${fuelItemId}`
    });
  }

  const label = `Nuclear power ${Number(powerMW.toFixed(3))} MW, ${reactorPlan.columns}×${reactorPlan.rows} reactors`;
  const blueprint = withBlockPorts<WiredBlueprint>({
    id,
    label,
    width: layout.width,
    height: layout.height,
    entities: [...layout.grid.getEntities()],
    inputs,
    outputs,
    powerConnections: layout.powerConnections,
    description: plainWords([
      ...flowLines({ bring: inputs, get: `${Number(powerMW.toFixed(3))} MW`, surplus: outputs }),
      `${reactorPlan.count} × ${parts.reactor.id} (${reactorPlan.columns}×${reactorPlan.rows}, ${Number(reactorPlan.thermalMW.toFixed(3))} MW thermal), ${exchangerCount} × ${parts.exchanger.id}, ${turbineCount} × ${parts.turbine.id} (${Number(capacityMW.toFixed(3))} MW), ${pumpCount} × ${parts.pump.id}.`,
      `${Number(powerMW.toFixed(3))} MW for the network and up to ${Number(ownUseMW.toFixed(4))} MW for its own arms: ${Number(totalFuelRate.toFixed(4))} ${fuelItemId}/s → ${spentFuelItemId}, ${Number(waterPerSecond.toFixed(3))} ${waterFluid}/s.`,
      ...issues.map(({ message }) => `${message}.`)
    ].join('\n'), catalog)
  }, catalog);

  requirePlaceable(surface, blueprint.entities, catalog);
  const { issues: validationIssues, thermal } = analyseNuclearPlant(blueprint, catalog, {
    plannedMW: powerMW, fuelItemId, spentFuelItemId
  });
  const blocking = validationIssues.find(({ severity }) => severity === 'error');
  if (blocking) {
    throw new PowerRequestError(blocking.code, blocking.message);
  }

  return {
    blueprint,
    reactorId: parts.reactor.id,
    heatPipeId: parts.heatPipe.id,
    exchangerId: parts.exchanger.id,
    turbineId: parts.turbine.id,
    pumpId: parts.pump.id,
    inserterId: inserter.id,
    poleId: layout.pole.id,
    reactorLayout: {
      rows: reactorPlan.rows,
      columns: reactorPlan.columns,
      count: reactorPlan.count,
      thermalMW: reactorPlan.thermalMW
    },
    exchangerCount,
    turbineCount,
    pumpCount,
    plannedMW: powerMW,
    ownUseMW,
    capacityMW,
    fuel: { itemId: fuelItemId, ratePerSecond: totalFuelRate },
    spentFuel: { itemId: spentFuelItemId, ratePerSecond: totalFuelRate },
    water: { fluidId: waterFluid, ratePerSecond: waterPerSecond },
    minExchangerTempC: thermal.minExchangerTempC,
    waterTiles: layout.waterTiles,
    issues
  };
}

/** Computes adaptive vertical heat-bus width so cumulative vertical heat transfer stays well within thermal budget. */
function computeBusWidth(
  reactorPlan: ReactorGridPlan,
  wing: WingPlan,
  coreTop: number,
  reactorHeight: number,
  reactorBaseMW: number,
  neighbourBonus: number,
  exchangerMW: number
): number {
  if (reactorPlan.count === 1) return 1;
  const events: Array<{ y: number; deltaMW: number }> = [];
  for (let r = 0; r < reactorPlan.rows; r++) {
    const verticalNeighbors = Number(r > 0) + Number(r < reactorPlan.rows - 1);
    const horizontalNeighbors = reactorPlan.columns === 2 ? 1 : 0;
    const reactorMW = reactorBaseMW * (1 + neighbourBonus * (verticalNeighbors + horizontalNeighbors));
    events.push({ y: coreTop + r * reactorHeight, deltaMW: reactorMW });
  }
  for (let k = 0; k < wing.stripExchangers.length; k++) {
    events.push({ y: 2 + k * stripPitch + 3, deltaMW: -wing.stripExchangers[k]! * exchangerMW });
  }
  events.sort((a, b) => a.y - b.y);
  let running = 0;
  let peak = 0;
  for (const event of events) {
    running += event.deltaMW;
    peak = Math.max(peak, Math.abs(running));
  }
  return Math.max(2, Math.ceil(peak / 150));
}

function layNuclearPlant(params: {
  parts: NuclearParts;
  rates: NuclearRates;
  reactorPlan: ReactorGridPlan;
  westWing: WingPlan | undefined;
  eastWing: WingPlan;
  pumpCount: number;
  inserter: EntityPrototype;
  beltId: string;
  undergroundBeltId: string;
  pole: EntityPrototype;
  catalog: IGameDataCatalog;
}): BuiltNuclearLayout | string {
  const { parts, rates, reactorPlan, westWing, eastWing, pumpCount, inserter, beltId, undergroundBeltId, pole, catalog } = params;
  const { reactor, heatPipe, exchanger, turbine, pump, pipe, undergroundPipe } = parts;

  // Verify catalog prototype geometry invariants without hardcoding entity IDs.
  const reactorSize = getEntityFootprint(reactor, 'N');
  const exchangerSize = getEntityFootprint(exchanger, 'N');
  const turbineSizeE = getEntityFootprint(turbine, 'E');
  if (reactorSize.width !== 5 || reactorSize.height !== 5) {
    return `${reactor.id} footprint is ${reactorSize.width}×${reactorSize.height}, expected 5×5`;
  }
  if (exchangerSize.width !== 3 || exchangerSize.height !== 2) {
    return `${exchanger.id} footprint is ${exchangerSize.width}×${exchangerSize.height}, expected 3×2`;
  }
  if (turbineSizeE.width !== 5 || turbineSizeE.height !== 3) {
    return `${turbine.id} rotated E footprint is ${turbineSizeE.width}×${turbineSizeE.height}, expected 5×3`;
  }
  for (const id of [inserter.id, beltId, undergroundBeltId, heatPipe.id, pipe.id, undergroundPipe.id]) {
    const size = getEntityFootprint(catalog.getEntity(id), 'N');
    if (size.width !== 1 || size.height !== 1) return `${id} is not one tile`;
  }
  const ugBeltGap = catalog.getEntity(undergroundBeltId).maxUndergroundDistance ?? 0;
  if (ugBeltGap < 3) return `${undergroundBeltId} span ${ugBeltGap} is shorter than required 3 tiles`;
  const ugPipeGap = undergroundPipe.maxUndergroundDistance ?? 0;
  if (ugPipeGap < 5) return `${undergroundPipe.id} span ${ugPipeGap} is shorter than required 5 tiles`;

  // Verify exchanger fluid & heat boxes match N/S strip geometry.
  const hxBoxesN = rotatedBoxes(exchanger, 'N');
  const hxSteamN = hxBoxesN.find(({ side, role }) => side === 'N' && role === 'output');
  const hxWaterW = hxBoxesN.find(({ side, role }) => side === 'W' && role !== 'output');
  const hxWaterE = hxBoxesN.find(({ side, role }) => side === 'E' && role !== 'output');
  const hxHeatN = rotatedHeatConnections(exchanger, 'N').find(({ side }) => side === 'S');
  if (!hxSteamN || !hxWaterW || !hxWaterE || !hxHeatN || hxSteamN.dx !== 1 || hxHeatN.dx !== 1 || hxWaterW.dy !== 1 || hxWaterE.dy !== 1) {
    return `${exchanger.id} connections do not fit the 7-tile strip geometry`;
  }
  const turbBoxesE = rotatedBoxes(turbine, 'E');
  if (!turbBoxesE.some(({ side, dx, dy }) => side === 'W' && dx === 0 && dy === 1)
    || !turbBoxesE.some(({ side, dx, dy }) => side === 'E' && dx === 4 && dy === 1)) {
    return `${turbine.id} does not pass hot fluid horizontally at dy=1 when facing E`;
  }
  const pumpDir = directions.find((dir) => rotatedBoxes(pump, dir).some(({ side, role }) => side === 'W' && role === 'output'));
  const waterTile = pumpDir && rotatedWaterTile(pump, pumpDir);
  if (!pumpDir || !waterTile || waterTile.dx < 1) {
    return `${pump.id} cannot face east with water to the east`;
  }

  const hasWestWing = !!westWing;
  const strips = reactorPlan.rows;
  const coreTop = hasWestWing ? Math.max(3, 1 + strips) : 3;
  const coreBottom = coreTop + strips * reactorSize.height;
  const height = Math.max(2 + strips * stripPitch + 1, 2 * (pumpCount - 1) + 1);

  const reactorBaseMW = reactor.powerSource.heatOutputKW / 1000;
  const eastBusWidth = computeBusWidth(reactorPlan, eastWing, coreTop, reactorSize.height, reactorBaseMW, reactor.powerSource.neighbourBonus, rates.exchangerMW);
  const westBusWidth = westWing
    ? computeBusWidth(reactorPlan, westWing, coreTop, reactorSize.height, reactorBaseMW, reactor.powerSource.neighbourBonus, rates.exchangerMW)
    : 0;

  // Compute exact x coordinates left to right.
  let cursor = 0;
  let westTurbLeft = 0;
  let westBridgeX = 0;
  let westGapX = 0;
  let westHxLeft = 0;
  let westHxRight = 0;
  let westWaterFeedX = 0;
  let westWaterUgX = 0;
  let westBusLeft = 0;

  if (westWing) {
    westTurbLeft = cursor;
    cursor += westWing.turbineCols * turbineSizeE.width;
    westBridgeX = cursor++;
    westGapX = cursor++; // Critical 1-tile air gap separating outermost west HX water port from west steam bridge.
    westHxLeft = cursor;
    cursor += westWing.exchangerCols * exchangerSize.width;
    westHxRight = cursor - 1;
    westWaterFeedX = cursor++;
    westWaterUgX = cursor++;
    westBusLeft = cursor;
    cursor += westBusWidth;
  }

  const westSpentX = cursor++;
  const westFuelX = cursor++;
  const westArmX = cursor++;
  const coreLeft = cursor;
  cursor += reactorPlan.columns * reactorSize.width;

  let eastArmX = 0;
  let eastFuelX = 0;
  let eastSpentX = 0;
  if (hasWestWing) {
    eastArmX = cursor++;
    eastFuelX = cursor++;
    eastSpentX = cursor++;
  }

  const eastBusLeft = cursor;
  cursor += eastBusWidth;
  const eastWaterUgX = cursor++;
  const eastWaterFeedX = cursor++;
  const eastHxLeft = cursor;
  cursor += eastWing.exchangerCols * exchangerSize.width;
  const eastGapX = cursor++; // Critical 1-tile air gap separating outermost east HX water port from east steam bridge.
  const eastBridgeX = cursor++;
  const eastTurbLeft = cursor;
  cursor += eastWing.turbineCols * turbineSizeE.width;

  const multiPump = pumpCount > 1;
  const eastShoreGapX = multiPump ? cursor++ : -1;
  const waterCollectorX = multiPump ? cursor++ : -1;
  const pumpX = cursor++;
  const width = cursor;

  const limit = catalog.fluidSegmentLimit;
  if (limit && (width > limit || height > limit)) {
    return `plant footprint ${width}×${height} exceeds fluid segment limit ${limit}`;
  }

  const grid = new TileGrid(catalog);
  const placeIfFree = (prototypeId: string, tx: number, ty: number, dir: CardinalDir = 'N') => {
    if (grid.canPlace(prototypeId, tx, ty, dir)) grid.place({ prototypeId, tx, ty, dir });
  };

  // 1. Place nuclear reactors.
  for (let col = 0; col < reactorPlan.columns; col++) {
    for (let row = 0; row < reactorPlan.rows; row++) {
      grid.place({
        prototypeId: reactor.id,
        tx: coreLeft + col * reactorSize.width,
        ty: coreTop + row * reactorSize.height,
        dir: 'N'
      });
    }
  }

  // 2. Place fuel-in belts, spent-fuel-out belts, reactor inserters, and (for 2xN) heat belt crossings.
  const poleZones: PoleZone[] = [];
  const westArms: PlacedEntity[] = [];
  const westPoleSlots: GridTile[] = [];
  const eastArms: PlacedEntity[] = [];
  const eastPoleSlots: GridTile[] = [];

  if (!hasWestWing) {
    // 1xR: West side has zero heat crossings, so plain belts serve every reactor cleanly.
    for (let ty = 0; ty <= coreTop + 1; ty++) grid.place({ prototypeId: beltId, tx: westFuelX, ty, dir: 'S' });
    for (let r = 0; r < strips; r++) {
      const ry = coreTop + r * reactorSize.height;
      westArms.push(grid.place({ prototypeId: inserter.id, tx: westArmX, ty: ry + 1, dir: 'W' }));
      westPoleSlots.push({ tx: westArmX, ty: ry + 2 });
      westArms.push(grid.place({ prototypeId: inserter.id, tx: westArmX, ty: ry + 3, dir: 'E' }));
      grid.place({ prototypeId: beltId, tx: westFuelX, ty: ry + 3, dir: 'W' });
      if (r < strips - 1) {
        grid.place({ prototypeId: undergroundBeltId, tx: westFuelX, ty: ry + 2, dir: 'S', undergroundType: 'input' });
        grid.place({ prototypeId: undergroundBeltId, tx: westFuelX, ty: ry + 4, dir: 'S', undergroundType: 'output' });
        grid.place({ prototypeId: beltId, tx: westFuelX, ty: ry + 5, dir: 'S' });
        grid.place({ prototypeId: beltId, tx: westFuelX, ty: ry + 6, dir: 'S' });
      }
    }
    for (let ty = coreTop + 3; ty < height; ty++) grid.place({ prototypeId: beltId, tx: westSpentX, ty, dir: 'S' });
  } else {
    // 2xN: West fuel goes South, U-turns East at coreBottom, East fuel goes North;
    // East spent-fuel goes South, U-turns West at coreBottom+1, merges onto West spent-fuel going South.
    for (let ty = 0; ty <= coreTop - 2; ty++) grid.place({ prototypeId: beltId, tx: westFuelX, ty, dir: 'S' });
    grid.place({ prototypeId: undergroundBeltId, tx: westFuelX, ty: coreTop - 1, dir: 'S', undergroundType: 'input' });

    for (let r = 0; r < strips; r++) {
      const ry = coreTop + r * reactorSize.height;
      // Heat pipes cross both 3-tile belt strips at dy = 0 (aligned with reactor ports (0,0,W) and (4,0,E)).
      for (const tx of [westSpentX, westFuelX, westArmX, eastArmX, eastFuelX, eastSpentX]) {
        grid.place({ prototypeId: heatPipe.id, tx, ty: ry, dir: 'N' });
      }

      // West reactor row r.
      grid.place({ prototypeId: undergroundBeltId, tx: westFuelX, ty: ry + 1, dir: 'S', undergroundType: 'output' });
      westArms.push(grid.place({ prototypeId: inserter.id, tx: westArmX, ty: ry + 1, dir: 'W' }));
      grid.place({ prototypeId: undergroundBeltId, tx: westFuelX, ty: ry + 2, dir: 'S', undergroundType: 'input' });
      westPoleSlots.push({ tx: westArmX, ty: ry + 2 });
      westArms.push(grid.place({ prototypeId: inserter.id, tx: westArmX, ty: ry + 3, dir: 'E' }));
      grid.place({ prototypeId: beltId, tx: westFuelX, ty: ry + 3, dir: 'W' });
      grid.place({ prototypeId: beltId, tx: westSpentX, ty: ry + 3, dir: 'S' });
      if (r > 0) {
        grid.place({ prototypeId: undergroundBeltId, tx: westSpentX, ty: ry + 1, dir: 'S', undergroundType: 'output' });
        grid.place({ prototypeId: beltId, tx: westSpentX, ty: ry + 2, dir: 'S' });
      }
      if (r < strips - 1) {
        grid.place({ prototypeId: undergroundBeltId, tx: westSpentX, ty: ry + 4, dir: 'S', undergroundType: 'input' });
      } else {
        grid.place({ prototypeId: beltId, tx: westSpentX, ty: ry + 4, dir: 'S' });
        grid.place({ prototypeId: undergroundBeltId, tx: westFuelX, ty: ry + 4, dir: 'S', undergroundType: 'output' });
      }

      // East reactor row r.
      eastPoleSlots.push({ tx: eastArmX, ty: ry + 1 });
      if (r > 0) {
        grid.place({ prototypeId: undergroundBeltId, tx: eastFuelX, ty: ry + 1, dir: 'N', undergroundType: 'input' });
        grid.place({ prototypeId: undergroundBeltId, tx: eastSpentX, ty: ry + 1, dir: 'S', undergroundType: 'output' });
        grid.place({ prototypeId: beltId, tx: eastSpentX, ty: ry + 2, dir: 'S' });
      }
      grid.place({ prototypeId: undergroundBeltId, tx: eastFuelX, ty: ry + 2, dir: 'N', undergroundType: 'output' });
      eastArms.push(grid.place({ prototypeId: inserter.id, tx: eastArmX, ty: ry + 2, dir: 'E' }));
      eastArms.push(grid.place({ prototypeId: inserter.id, tx: eastArmX, ty: ry + 3, dir: 'W' }));
      grid.place({ prototypeId: beltId, tx: eastFuelX, ty: ry + 3, dir: 'E' });
      grid.place({ prototypeId: beltId, tx: eastSpentX, ty: ry + 3, dir: 'S' });
      if (r < strips - 1) {
        grid.place({ prototypeId: undergroundBeltId, tx: eastSpentX, ty: ry + 4, dir: 'S', undergroundType: 'input' });
      } else {
        grid.place({ prototypeId: undergroundBeltId, tx: eastFuelX, ty: ry + 4, dir: 'N', undergroundType: 'input' });
        grid.place({ prototypeId: beltId, tx: eastSpentX, ty: ry + 4, dir: 'S' });
      }
    }

    // Bottom U-turn belts beneath the 2xN reactor core (completely inside [westSpentX .. eastSpentX]).
    for (let tx = westFuelX; tx < eastFuelX; tx++) grid.place({ prototypeId: beltId, tx, ty: coreBottom, dir: 'E' });
    grid.place({ prototypeId: beltId, tx: eastFuelX, ty: coreBottom, dir: 'N' });
    grid.place({ prototypeId: beltId, tx: eastSpentX, ty: coreBottom, dir: 'S' });
    for (let tx = westSpentX + 1; tx <= eastSpentX; tx++) grid.place({ prototypeId: beltId, tx, ty: coreBottom + 1, dir: 'W' });
    for (let ty = coreBottom; ty < height; ty++) grid.place({ prototypeId: beltId, tx: westSpentX, ty, dir: 'S' });
  }

  poleZones.push({ tiles: westPoleSlots, powered: westArms });
  if (eastArms.length) poleZones.push({ tiles: eastPoleSlots, powered: eastArms });

  // 3. Place East wing (and West wing for 2xN).
  const placeWing = (cfg: {
    side: 'E' | 'W';
    plan: WingPlan;
    busLeft: number;
    busWidth: number;
    waterUgX: number;
    waterFeedX: number;
    hxLeft: number;
    hxRight: number;
    gapX: number;
    bridgeX: number;
    turbLeft: number;
    turbRight: number;
  }) => {
    const isEast = cfg.side === 'E';
    const lastStripHeatBottom = 2 + (strips - 1) * stripPitch + 4;
    const busTop = Math.min(coreTop, 5);
    const busBottom = Math.max(
      coreTop + (strips - 1) * reactorSize.height + (!hasWestWing ? reactorSize.height - 1 : 0),
      lastStripHeatBottom
    );
    for (let ty = busTop; ty <= busBottom; ty++) {
      for (let tx = cfg.busLeft; tx < cfg.busLeft + cfg.busWidth; tx++) {
        grid.place({ prototypeId: heatPipe.id, tx, ty, dir: 'N' });
      }
    }

    // Water drop through blank spacer row ty = 1 into Strip 0 water manifold.
    grid.place({ prototypeId: pipe.id, tx: cfg.waterUgX, ty: 1, dir: 'N' });

    const turbRowEntities = new Map<number, PlacedEntity[]>();
    const addTurbToRow = (rowY: number, entity: PlacedEntity) => {
      const list = turbRowEntities.get(rowY) ?? [];
      list.push(entity);
      turbRowEntities.set(rowY, list);
    };

    for (let k = 0; k < strips; k++) {
      const stripTop = 2 + k * stripPitch;
      const hxCount = cfg.plan.stripExchangers[k]!;
      const turbCount = cfg.plan.stripTurbines[k]!;
      const uHx = Math.ceil(hxCount / 2);
      const lHx = Math.floor(hxCount / 2);
      const uTurb = Math.ceil(turbCount / 2);
      const lTurb = Math.floor(turbCount / 2);
      const cols = Math.max(uHx, lHx);
      const hasLowerWater = lHx > 0 || k < strips - 1;

      // 2-wide heat trunk extending from vertical bus across water manifold through all active HX columns.
      if (cols > 0) {
        const trunkStart = isEast ? cfg.waterUgX : cfg.hxRight - (cols * exchangerSize.width - 2);
        const trunkEnd = isEast ? cfg.hxLeft + cols * exchangerSize.width - 2 : cfg.waterUgX;
        for (let tx = trunkStart; tx <= trunkEnd; tx++) {
          grid.place({ prototypeId: heatPipe.id, tx, ty: stripTop + 3, dir: 'N' });
          grid.place({ prototypeId: heatPipe.id, tx, ty: stripTop + 4, dir: 'N' });
        }
      }

      // Vertical water manifold (underground conduit jumps across the 2-wide heat trunk at stripTop+3..4).
      placeIfFree(pipe.id, cfg.waterUgX, stripTop);
      placeIfFree(pipe.id, cfg.waterFeedX, stripTop);
      grid.place({ prototypeId: pipe.id, tx: cfg.waterFeedX, ty: stripTop + 1, dir: 'N' });
      grid.place({ prototypeId: pipe.id, tx: cfg.waterFeedX, ty: stripTop + 2, dir: 'N' });
      if (hasLowerWater) {
        grid.place({ prototypeId: undergroundPipe.id, tx: cfg.waterUgX, ty: stripTop + 1, dir: 'N' });
        grid.place({ prototypeId: undergroundPipe.id, tx: cfg.waterUgX, ty: stripTop + 6, dir: 'S' });
        placeIfFree(pipe.id, cfg.waterUgX, stripTop + 7);
        placeIfFree(pipe.id, cfg.waterFeedX, stripTop + 7);
        if (lHx > 0) {
          grid.place({ prototypeId: pipe.id, tx: cfg.waterFeedX, ty: stripTop + 6, dir: 'N' });
          grid.place({ prototypeId: pipe.id, tx: cfg.waterFeedX, ty: stripTop + 5, dir: 'N' });
        }
      }

      // Upper and lower heat exchangers, grown outward from the water manifold.
      for (let c = 0; c < uHx; c++) {
        const tx = isEast ? cfg.hxLeft + c * exchangerSize.width : cfg.hxRight - (c + 1) * exchangerSize.width + 1;
        grid.place({ prototypeId: exchanger.id, tx, ty: stripTop + 1, dir: 'N' });
      }
      for (let c = 0; c < lHx; c++) {
        const tx = isEast ? cfg.hxLeft + c * exchangerSize.width : cfg.hxRight - (c + 1) * exchangerSize.width + 1;
        grid.place({ prototypeId: exchanger.id, tx, ty: stripTop + 5, dir: 'S' });
      }

      // Steam headers (extending across the 1-tile air gap `gapX` to `bridgeX`, leaving 1 empty tile next to `waterFeedX`).
      if (uHx > 0) {
        const steamStart = isEast ? cfg.hxLeft + 1 : cfg.bridgeX;
        const steamEnd = isEast ? cfg.bridgeX : cfg.hxRight - 1;
        for (let tx = steamStart; tx <= steamEnd; tx++) placeIfFree(pipe.id, tx, stripTop);
      }
      if (lHx > 0) {
        const steamStart = isEast ? cfg.hxLeft + 1 : cfg.bridgeX;
        const steamEnd = isEast ? cfg.bridgeX : cfg.hxRight - 1;
        for (let tx = steamStart; tx <= steamEnd; tx++) placeIfFree(pipe.id, tx, stripTop + 7);
      }

      // Vertical steam bridge connecting upper/lower headers and upper/lower turbine rows (separated from HX by `gapX`).
      const bridgeEnd = Math.max(
        lHx > 0 ? stripTop + 7 : stripTop,
        lTurb > 0 ? stripTop + 5 : uTurb > 0 ? stripTop + 2 : stripTop,
        k < strips - 1 ? stripTop + 7 : stripTop
      );
      for (let ty = stripTop; ty <= bridgeEnd; ty++) placeIfFree(pipe.id, cfg.bridgeX, ty);

      // Steam turbines grown outward from `bridgeX`, end-to-end.
      for (let c = 0; c < uTurb; c++) {
        const tx = isEast ? cfg.turbLeft + c * turbineSizeE.width : cfg.bridgeX - (c + 1) * turbineSizeE.width;
        addTurbToRow(stripTop, grid.place({ prototypeId: turbine.id, tx, ty: stripTop + 1, dir: 'E' }));
      }
      for (let c = 0; c < lTurb; c++) {
        const tx = isEast ? cfg.turbLeft + c * turbineSizeE.width : cfg.bridgeX - (c + 1) * turbineSizeE.width;
        addTurbToRow(stripTop + 7, grid.place({ prototypeId: turbine.id, tx, ty: stripTop + 4, dir: 'E' }));
      }
    }

    // Turbine pole rows: ty = 2, 9, 16, ... spanning the wing's turbine band.
    for (const rowY of [...turbRowEntities.keys()].sort((a, b) => a - b)) {
      const tiles: GridTile[] = [];
      for (let tx = cfg.turbLeft; tx <= cfg.turbRight; tx++) tiles.push({ tx, ty: rowY });
      poleZones.push({ tiles, powered: turbRowEntities.get(rowY)! });
    }
  };

  if (westWing) {
    placeWing({
      side: 'W',
      plan: westWing,
      busLeft: westBusLeft,
      busWidth: westBusWidth,
      waterUgX: westWaterUgX,
      waterFeedX: westWaterFeedX,
      hxLeft: westHxLeft,
      hxRight: westHxRight,
      gapX: westGapX,
      bridgeX: westBridgeX,
      turbLeft: westTurbLeft,
      turbRight: westBridgeX - 1
    });
  }
  placeWing({
    side: 'E',
    plan: eastWing,
    busLeft: eastBusLeft,
    busWidth: eastBusWidth,
    waterUgX: eastWaterUgX,
    waterFeedX: eastWaterFeedX,
    hxLeft: eastHxLeft,
    hxRight: eastGapX - 1,
    gapX: eastGapX,
    bridgeX: eastBridgeX,
    turbLeft: eastTurbLeft,
    turbRight: eastTurbLeft + eastWing.turbineCols * turbineSizeE.width - 1
  });

  // 4. Top horizontal water header (ty = 0) and East shore offshore pumps (spaced by 2 tiles if multi-pump).
  const waterHeaderLeft = hasWestWing ? westWaterUgX : eastWaterUgX;
  const waterHeaderRight = multiPump ? waterCollectorX : pumpX - 1;
  for (let tx = waterHeaderLeft; tx <= waterHeaderRight; tx++) {
    if (hasWestWing && tx === westFuelX) continue;
    if (hasWestWing && tx === westFuelX - 1) {
      grid.place({ prototypeId: undergroundPipe.id, tx, ty: 0, dir: 'W' });
    } else if (hasWestWing && tx === westFuelX + 1) {
      grid.place({ prototypeId: undergroundPipe.id, tx, ty: 0, dir: 'E' });
    } else {
      grid.place({ prototypeId: pipe.id, tx, ty: 0, dir: 'N' });
    }
  }

  const waterTiles: Array<{ tx: number; ty: number }> = [];
  if (!multiPump) {
    grid.place({ prototypeId: pump.id, tx: pumpX, ty: 0, dir: pumpDir });
    waterTiles.push({ tx: pumpX + waterTile.dx, ty: waterTile.dy });
  } else {
    // 1-tile air gap at eastShoreGapX prevents waterCollectorX from touching the eastmost turbine steam port.
    const collectorEnd = 2 * (pumpCount - 1);
    for (let ty = 1; ty <= collectorEnd; ty++) {
      grid.place({ prototypeId: pipe.id, tx: waterCollectorX, ty, dir: 'N' });
    }
    for (let p = 0; p < pumpCount; p++) {
      const py = 2 * p;
      grid.place({ prototypeId: pump.id, tx: pumpX, ty: py, dir: pumpDir });
      waterTiles.push({ tx: pumpX + waterTile.dx, ty: py + waterTile.dy });
    }
    // Unused reference guard: eastShoreGapX is intentionally left empty for ty >= 1.
    void eastShoreGapX;
  }

  // 5. Place electric poles covering all inserters and turbines in a single connected network (<= 5 wires/pole).
  const poles = placePowerPoles(pole, poleZones, grid, catalog, width, height);
  if (typeof poles === 'string') return poles;

  return {
    grid,
    pole,
    poleCount: poles.count,
    width,
    height,
    fuelPortX: westFuelX,
    spentPortX: westSpentX,
    waterTiles,
    powerConnections: poles.connections
  };
}
