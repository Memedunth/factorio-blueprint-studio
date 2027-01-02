import type { BeltTier, CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { flowLines, plainWords } from '../naming/playerNames.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { findHeatingTower } from '../stamps/heatedRow.js';
import { electricShare, rotatedHeatConnections, selectNuclearParts } from './nuclearModel.js';
import type { NuclearParts } from './nuclearModel.js';
import { analyseNuclearPlant } from './nuclearValidation.js';
import { placePowerPoles } from './powerPoles.js';
import type { PoleZone } from './powerPoles.js';
import { powerSurface, requirePlaceable, requirePumpedFluid } from './powerSurface.js';
import {
  PowerRequestError, powerEpsilon, rotatedBoxes, rotatedWaterTile, selectFuelInserter, steamPoleCandidates, waterPerSteamUnit
} from './steamModel.js';

export interface HeatingTowerPlantRequest {
  /** Electric power the plant must give the network besides its own arms, MW. */
  powerMW: number;
  beltTier: BeltTier;
  /** Any fuel of the tower whose rate one arm can carry. */
  fuelItemId: string;
  surfaceId?: string;
  reactorId?: string;
  exchangerId?: string;
  turbineId?: string;
  pumpId?: string;
  inserterId?: string;
  poleId?: string;
}

export interface HeatingTowerPlant {
  blueprint: ReturnType<typeof withBlockPorts<WiredBlueprint>>;
  reactorId: string;
  exchangerId: string;
  turbineId: string;
  pumpId: string;
  inserterId: string;
  poleId: string;
  reactorCount: number;
  exchangerCount: number;
  turbineCount: number;
  pumpCount: number;
  plannedMW: number;
  ownUseMW: number;
  capacityMW: number;
  /** A tower burns at full power whatever the load. */
  fuel: { itemId: string; ratePerSecond: number };
  water: { fluidId: string; ratePerSecond: number };
  waterTiles: Array<{ tx: number; ty: number }>;
  minExchangerTempC: number;
  issues: ValidationIssue[];
}

/** Rows of a module from its top: turbines of three rows around each steam row, exchangers against the heat row. */
const rows = { upperSteam: 1, belt: 1, arm: 2, tower: 3, upperExchanger: 2, heat: 4, lowerExchanger: 5, lowerSteam: 7, height: 9 } as const;

/**
 * A power plant on heating towers, the usual power of Gleba: any chemical fuel, no spent fuel and no neighbour bonus, so
 * towers do not have to touch. A module is one tower with a heat pipe running east between two rows of exchangers, each
 * row passing its steam on to a line of turbines; water comes back between the turbines from a column on the east, shared
 * by as many modules as one shore pump waters. Modules stand one under another, each with its own fuel port.
 */
export function buildHeatingTowerPlant(request: HeatingTowerPlantRequest, catalog: IGameDataCatalog): HeatingTowerPlant {
  const { powerMW, beltTier, fuelItemId } = request;
  if (!(Number.isFinite(powerMW) && powerMW > 0)) throw new PowerRequestError('POWER_INVALID_REQUEST', `powerMW must be a positive number, got ${powerMW}`);
  const surface = powerSurface(catalog, request.surfaceId);
  const reactorId = request.reactorId ?? findHeatingTower(catalog)?.id;
  if (!reactorId) throw new PowerRequestError('POWER_REACTOR_UNSUITABLE', 'Catalog has no heating tower');
  const parts = selectNuclearParts(catalog, {
    reactorId, exchangerId: request.exchangerId, turbineId: request.turbineId, pumpId: request.pumpId
  });
  const { reactor, exchanger, turbine, pump } = parts;
  const waterFluid = exchanger.powerSource.inputFluidId!;
  requirePumpedFluid(surface, waterFluid);
  const fuelMJ = catalog.getFuelValueMJ?.(fuelItemId) ?? 0;
  const categories = catalog.getFuelCategories?.(fuelItemId);
  if (!(fuelMJ > 0) || !reactor.burnerPowerKW || (categories && reactor.fuelCategories && !categories.some((id) => reactor.fuelCategories!.includes(id)))) {
    throw new PowerRequestError('POWER_FUEL_UNSUITABLE', `${reactor.id} does not burn ${fuelItemId}`);
  }
  const fuelPerTower = reactor.burnerPowerKW / 1000 / fuelMJ;
  const inserter = selectFuelInserter(catalog, fuelPerTower, request.inserterId);
  if (fuelPerTower > catalog.getBeltThroughput(beltTier) + powerEpsilon) {
    throw new PowerRequestError('POWER_BELT_TOO_SLOW', `One ${reactor.id} burns ${fuelPerTower.toFixed(3)} ${fuelItemId}/s, more than a ${beltTier} belt carries`);
  }

  const armMW = (inserter.electricPowerKW ?? 0) / 1000;
  const share = electricShare(exchanger, turbine);
  const towerMW = reactor.powerSource.heatOutputKW / 1000 * share;
  const exchangerMW = exchanger.powerSource.consumptionKW / 1000 * share;
  const turbineMW = turbine.powerSource.maxOutputKW / 1000;
  const reactorCount = Math.ceil(powerMW / (towerMW - armMW) - powerEpsilon);
  const ownUseMW = reactorCount * armMW;
  const moduleMW = (powerMW + ownUseMW) / reactorCount;
  /** Exchangers and turbines of the upper and the lower row: each row's steam goes only to its own turbines. */
  const exchangers = Math.ceil(moduleMW / exchangerMW - powerEpsilon);
  const banks = [Math.ceil(exchangers / 2), Math.floor(exchangers / 2)].filter((count) => count > 0)
    .map((count) => ({ exchangers: count, turbines: Math.ceil(count * exchangerMW / turbineMW - powerEpsilon) }));

  const waterPerModule = exchangers * exchanger.powerSource.outputFluidPerSecond * waterPerSteamUnit;
  const modulesPerPump = Math.floor(pump.fluidCapacity! / waterPerModule + powerEpsilon);
  if (modulesPerPump < 1) throw new PowerRequestError('POWER_PUMP_UNSUITABLE', `${pump.id} cannot water one ${reactor.id}`);

  const failures: string[] = [];
  const layouts = steamPoleCandidates(catalog, request.poleId).flatMap((pole) => {
    const layout = layModules(reactorCount, banks, parts, inserter, catalog.getBeltEntityId(beltTier), modulesPerPump, pole, catalog);
    if (typeof layout !== 'string') return [layout];
    failures.push(`${pole.id}: ${layout}`);
    return [];
  });
  const [layout] = layouts.sort((a, b) => a.poleCount - b.poleCount || (a.pole.id < b.pole.id ? -1 : 1));
  if (!layout) throw new PowerRequestError('POWER_POLE_UNSUITABLE', failures.join('; '));

  const id = 'heating-tower-power';
  const exchangerCount = reactorCount * exchangers;
  const turbineCount = reactorCount * banks.reduce((sum, { turbines }) => sum + turbines, 0);
  const waterPerSecond = reactorCount * waterPerModule;
  const issues: ValidationIssue[] = [{
    code: 'POWER_SHORE', severity: 'warning', blockId: id,
    message: `Every ${pump.id} must stand on the shore with ${waterFluid} east of it; the map is not checked`
  }, {
    code: 'POWER_BOOTSTRAP', severity: 'warning', blockId: id,
    message: `${inserter.id} arms feed the towers on the plant's own power: it starts on a powered network or once every ${reactor.id} gets ${fuelItemId} by hand`
  }, {
    code: 'POWER_CONTINUOUS_BURN', severity: 'warning', blockId: id,
    message: `Fuel is planned for ${reactor.id} at full burn, whatever the load`
  }];
  const inputs = layout.fuelRows.map((ty, index): PortSpec => ({
    id: `${id}-in-${fuelItemId}-${index + 1}`, itemId: fuelItemId, isFluid: false, laneCount: 1, side: 'left', offsetTile: ty, ratePerSec: fuelPerTower
  }));
  const capacityMW = Math.min(reactorCount * towerMW, exchangerCount * exchangerMW);
  const { width, height } = layout.grid.getBounds();
  const blueprint = withBlockPorts<WiredBlueprint>({
    id, label: `Heating tower power ${Number(powerMW.toFixed(3))} MW`, width, height, entities: [...layout.grid.getEntities()], inputs, outputs: [],
    powerConnections: layout.connections,
    description: plainWords([
      ...flowLines({ bring: inputs, get: `${Number(powerMW.toFixed(3))} MW` }),
      `${reactorCount} × ${reactor.id}, ${exchangerCount} × ${exchanger.id}, ${turbineCount} × ${turbine.id} (${Number(capacityMW.toFixed(3))} MW), ${layout.pumpCount} × ${pump.id}.`,
      `${Number(powerMW.toFixed(3))} MW for the network and up to ${Number(ownUseMW.toFixed(4))} MW for its own arms: ${Number((reactorCount * fuelPerTower).toFixed(4))} ${fuelItemId}/s, ${Number(waterPerSecond.toFixed(3))} ${waterFluid}/s.`,
      ...issues.map(({ message }) => `${message}.`)
    ].join('\n'), catalog)
  }, catalog);
  requirePlaceable(surface, blueprint.entities, catalog);
  const { thermal } = analyseNuclearPlant(blueprint, catalog, { plannedMW: powerMW, fuelItemId, noSpentFuel: true });
  return {
    blueprint, reactorId: reactor.id, exchangerId: exchanger.id, turbineId: turbine.id, pumpId: pump.id, inserterId: inserter.id, poleId: layout.pole.id,
    reactorCount, exchangerCount, turbineCount, pumpCount: layout.pumpCount, plannedMW: powerMW, ownUseMW, capacityMW,
    fuel: { itemId: fuelItemId, ratePerSecond: reactorCount * fuelPerTower }, water: { fluidId: waterFluid, ratePerSecond: waterPerSecond },
    waterTiles: layout.waterTiles, minExchangerTempC: thermal.minExchangerTempC, issues
  };
}

interface Layout {
  grid: TileGrid;
  pole: EntityPrototype;
  poleCount: number;
  pumpCount: number;
  connections: Array<[number, number]>;
  fuelRows: number[];
  waterTiles: Array<{ tx: number; ty: number }>;
}

/** The connections the module relies on, checked against the data instead of assumed. */
function shapesFit({ reactor, exchanger, turbine }: NuclearParts): boolean {
  const size = (entity: EntityPrototype, dir: CardinalDir, width: number, height: number) => {
    const found = getEntityFootprint(entity, dir);
    return found.width === width && found.height === height;
  };
  const steam = (dir: CardinalDir) => rotatedBoxes(exchanger, dir).find(({ role }) => role === 'output');
  const water = (dir: CardinalDir) => rotatedBoxes(exchanger, dir).filter(({ role }) => role !== 'output');
  const line = rotatedBoxes(turbine, 'E');
  return size(reactor, 'N', 3, 3) && rotatedHeatConnections(reactor, 'N').some(({ dx, dy, side }) => dx === 2 && dy === 1 && side === 'E')
    && size(exchanger, 'N', 3, 2) && size(turbine, 'E', 5, 3)
    && rotatedHeatConnections(exchanger, 'N').some(({ dx, side }) => dx === 1 && side === 'S')
    && rotatedHeatConnections(exchanger, 'S').some(({ dx, side }) => dx === 1 && side === 'N')
    && steam('N')?.side === 'N' && steam('N')?.dx === 1 && steam('S')?.side === 'S' && steam('S')?.dx === 1
    && water('N').every(({ dy }) => dy === 1) && water('S').every(({ dy }) => dy === 0)
    && line.some(({ side, dx, dy }) => side === 'W' && dx === 0 && dy === 1) && line.some(({ side, dx, dy }) => side === 'E' && dx === 4 && dy === 1);
}

function layModules(
  count: number, banks: ReadonlyArray<{ exchangers: number; turbines: number }>, parts: NuclearParts, inserter: EntityPrototype,
  beltId: string, modulesPerPump: number, pole: EntityPrototype, catalog: IGameDataCatalog
): Layout | string {
  if (!shapesFit(parts)) return `${parts.reactor.id}, ${parts.exchanger.id} and ${parts.turbine.id} do not have the connections of this layout`;
  const { reactor, heatPipe, exchanger, turbine, pump, pipe } = parts;
  const pumpDir = (['N', 'E', 'S', 'W'] as const).find((dir) => rotatedBoxes(pump, dir).some(({ side, role }) => side === 'W' && role === 'output'));
  const waterTile = pumpDir && rotatedWaterTile(pump, pumpDir);
  if (!pumpDir || !waterTile || waterTile.dx < 1) return `${pump.id} cannot face west with water to the east`;

  const grid = new TileGrid(catalog);
  const place = (prototypeId: string, tx: number, ty: number, dir: CardinalDir = 'N') => grid.place({ prototypeId, tx, ty, dir });
  const exchangerLeft = 4;
  const exchangerWidth = 3;
  const turbineLength = 5;
  const waterColumn = exchangerLeft + exchangerWidth * banks[0]!.exchangers;
  const turbineLeft = waterColumn + 1;
  // One free column: the far end of the last turbine is open and must not meet the water.
  const riser = turbineLeft + turbineLength * Math.max(...banks.map(({ turbines }) => turbines)) + 1;
  const height = count * rows.height;
  const zones: PoleZone[] = [];
  const fuelRows: number[] = [];
  const waterTiles: Layout['waterTiles'] = [];
  for (let index = 0; index < count; index++) {
    const top = index * rows.height;
    place(beltId, 0, top + rows.belt, 'E');
    place(beltId, 1, top + rows.belt, 'E');
    fuelRows.push(top + rows.belt);
    const arm = place(inserter.id, 1, top + rows.arm);
    place(reactor.id, 0, top + rows.tower);
    const lastExchanger = exchangerLeft + exchangerWidth * (banks[0]!.exchangers - 1);
    for (let tx = 3; tx <= lastExchanger + 1; tx++) place(heatPipe.id, tx, top + rows.heat);
    const turbines: PlacedEntity[] = [];
    for (const [bank, { exchangers, turbines: turbineCount }] of banks.entries()) {
      const steamRow = top + (bank === 0 ? rows.upperSteam : rows.lowerSteam);
      // The lower row is filled from the east too, next to the water column it drinks from.
      const first = waterColumn - exchangerWidth * exchangers;
      for (let column = 0; column < exchangers; column++) {
        place(exchanger.id, first + column * exchangerWidth, top + (bank === 0 ? rows.upperExchanger : rows.lowerExchanger), bank === 0 ? 'N' : 'S');
      }
      for (let tx = first + 1; tx < turbineLeft; tx++) place(pipe.id, tx, steamRow);
      for (let column = 0; column < turbineCount; column++) turbines.push(place(turbine.id, turbineLeft + column * turbineLength, steamRow - 1, 'E'));
    }
    // Water: from the riser west between the turbines to both rows of exchangers.
    for (let ty = rows.heat - 1; ty <= rows.heat + (banks.length > 1 ? 1 : 0); ty++) place(pipe.id, waterColumn, top + ty);
    for (let tx = waterColumn + 1; tx <= riser; tx++) place(pipe.id, tx, top + rows.heat);
    if (index % modulesPerPump === 0) {
      place(pump.id, riser + 1, top + rows.heat, pumpDir);
      waterTiles.push({ tx: riser + 1 + waterTile.dx, ty: top + rows.heat + waterTile.dy });
    } else for (let ty = top + rows.heat - rows.height + 1; ty < top + rows.heat; ty++) place(pipe.id, riser, ty);
    zones.push({ tiles: [{ tx: 2, ty: top + rows.arm }, { tx: 3, ty: top + rows.arm }], powered: [arm] });
    zones.push({
      tiles: Array.from({ length: riser - turbineLeft }, (_, column) => ({ tx: turbineLeft + column, ty: top + rows.heat - 1 })), powered: turbines
    });
  }
  const poles = placePowerPoles(pole, zones, grid, catalog, riser + 1, height);
  if (typeof poles === 'string') return poles;
  return {
    grid, pole, poleCount: poles.count, pumpCount: waterTiles.length, connections: poles.connections, fuelRows, waterTiles };
}
