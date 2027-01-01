import type { BeltTier, CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { isPipe } from '../grid/entityRoles.js';
import { polePowers } from '../mining/miningModel.js';
import { flowLines } from '../naming/playerNames.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { maxCopperWiresPerPole } from '../validators/powerCoverageRule.js';
import { powerSurface, requirePlaceable, requirePumpedFluid } from './powerSurface.js';
import {
  PowerRequestError, powerEpsilon, rotatedBoxes, rotatedWaterTile, selectFuelInserter, selectShorePump, selectSteamPair,
  steamPoleCandidates, steamRates
} from './steamModel.js';
import type { ShorePump, SteamGenerator, SteamHeater, SteamRates } from './steamModel.js';

export interface SteamPlantRequest {
  /**
   * Electric power the plant must give the network besides its own arms, MW. The smallest number of generators that
   * gives it is placed.
   */
  powerMW: number;
  /** Tier of the fuel belts. */
  beltTier: BeltTier;
  /** Defaults to the catalog's fuel. */
  fuelItemId?: string;
  heaterId?: string;
  generatorId?: string;
  pumpId?: string;
  /** Defaults to the slowest electric arm that keeps a heater burning. */
  inserterId?: string;
  /** Defaults to the one-tile pole that needs the fewest poles. */
  poleId?: string;
  /** Surface the plant stands on: its lakes must give the water and every building must be allowed there. */
  surfaceId?: string;
}

export interface SteamPlant {
  blueprint: ReturnType<typeof withBlockPorts<WiredBlueprint>>;
  heaterId: string;
  generatorId: string;
  pumpId: string;
  inserterId: string;
  poleId: string;
  heaterCount: number;
  generatorCount: number;
  /** One shore pump and one fuel belt per module; modules stand one under another. */
  moduleCount: number;
  plannedMW: number;
  /** Peak draw of the plant's own arms, carried by its generators on top of `plannedMW`. */
  ownUseMW: number;
  /** What the generators give at full output. */
  capacityMW: number;
  /** Fuel and water at the planned power plus the plant's own use, for the whole plant. */
  fuel: { itemId: string; ratePerSecond: number };
  water: { fluidId: string; ratePerSecond: number };
  /** Tiles that must be water, relative to the blueprint's top-left tile: one per shore pump, beyond the east edge. */
  waterTiles: Array<{ tx: number; ty: number }>;
  /** Warnings about what is assumed and not modelled; the description repeats them. */
  issues: ValidationIssue[];
}

interface Parts {
  heater: SteamHeater;
  generator: SteamGenerator;
  pump: ShorePump;
  inserter: EntityPrototype;
  beltId: string;
  rates: SteamRates;
}

/** Heaters of one module: the upper row is full from the west, the lower one ends at the east where the water enters. */
interface Module {
  columns: number;
  upper: number;
  lower: number;
  /** Generators behind each heater: upper row west to east, then lower row east to west. */
  generators: number[];
}

/** Rows of one half, counted from the belt outwards: the arm, the heater, the generators with a pipe gap after the first. */
interface Half {
  height: number;
  heaterRows: number;
  /** Top row offset of each generator from the half's heater, outwards. */
  generatorOffsets: number[];
  gapOffset?: number;
}

/**
 * A steam plant in modules of one shore pump and one fuel belt, each as large as both can keep going. A module is a
 * row of columns: each column holds a heater above a shared fuel belt and one below it, each heater with its
 * generators stacked outwards. Heaters pass water to each other, the pump on the east edge feeds both rows through
 * one pipe column, and poles stand in the rows of arms and in a gap between the first and the second generator, where
 * a pipe carries the hot fluid on.
 */
export function buildSteamPlant(request: SteamPlantRequest, catalog: IGameDataCatalog): SteamPlant {
  const { powerMW, beltTier } = request;
  if (!(Number.isFinite(powerMW) && powerMW > 0)) throw new PowerRequestError('POWER_INVALID_REQUEST', `powerMW must be a positive number, got ${powerMW}`);
  const fuelItemId = request.fuelItemId ?? catalog.defaults?.fuelItemId;
  if (!fuelItemId) throw new PowerRequestError('POWER_FUEL_UNSUITABLE', 'Catalog names no fuel and the request gives none');
  const { heater, generator } = selectSteamPair(catalog, request.heaterId, request.generatorId);
  const surface = powerSurface(catalog, request.surfaceId);
  requirePumpedFluid(surface, heater.powerSource.inputFluidId!);
  const pump = selectShorePump(catalog, request.pumpId);
  const rates = steamRates(catalog, heater, generator, pump, fuelItemId);
  const inserter = selectFuelInserter(catalog, rates.fuelPerHeater, request.inserterId);
  const parts: Parts = { heater, generator, pump, inserter, beltId: catalog.getBeltEntityId(beltTier), rates };

  // The plant's own arms draw from the network it feeds, so the generators carry them on top of the request.
  const armMW = (inserter.electricPowerKW ?? 0) / 1000;
  let heaterCount = 0;
  let generatorCount = 0;
  for (let previous = -1; heaterCount !== previous;) {
    previous = heaterCount;
    generatorCount = Math.ceil((powerMW + heaterCount * armMW) / rates.generatorMW - powerEpsilon);
    heaterCount = Math.ceil(generatorCount / rates.generatorsPerHeater - powerEpsilon);
  }
  const ownUseMW = heaterCount * armMW;
  const beltThroughput = catalog.getBeltThroughput(beltTier);
  const heatersPerBelt = Math.floor(beltThroughput / rates.fuelPerHeater + powerEpsilon);
  if (heatersPerBelt < 1) {
    throw new PowerRequestError('POWER_BELT_TOO_SLOW',
      `One ${heater.id} burns ${rates.fuelPerHeater.toFixed(3)} ${fuelItemId}/s, a ${beltTier} belt carries ${beltThroughput}`);
  }
  const moduleCount = Math.ceil(heaterCount / Math.min(rates.heatersPerPump, heatersPerBelt) - powerEpsilon);
  const modules: Module[] = [];
  let remainingGenerators = generatorCount;
  for (let index = 0; index < moduleCount; index++) {
    const heaters = Math.floor(heaterCount / moduleCount) + Number(index < heaterCount % moduleCount);
    // Every heater is full but the plant's last one, which takes what is left.
    const generators = Array.from({ length: heaters }, () => {
      const count = Math.min(rates.generatorsPerHeater, remainingGenerators);
      remainingGenerators -= count;
      return count;
    });
    modules.push({ columns: Math.ceil(heaters / 2), upper: Math.ceil(heaters / 2), lower: Math.floor(heaters / 2), generators });
  }

  const failures: string[] = [];
  const layouts = steamPoleCandidates(catalog, request.poleId).flatMap((pole) => {
    const layout = layPlant(modules, parts, pole, catalog);
    if (typeof layout !== 'string') return [layout];
    failures.push(`${pole.id}: ${layout}`);
    return [];
  });
  const [layout] = layouts.sort((a, b) => a.poleCount - b.poleCount || (a.pole.id < b.pole.id ? -1 : 1));
  if (!layout) throw new PowerRequestError('POWER_POLE_UNSUITABLE', failures.join('; '));

  const id = 'steam-power';
  const capacityMW = generatorCount * rates.generatorMW;
  const heatMW = (powerMW + ownUseMW) / generator.powerSource.effectivity;
  // Burners of the base game turn all fuel energy into heat; the catalog has no burner effectivity yet.
  const fuelPerSecond = heatMW / rates.fuelMJ;
  const waterPerSecond = heatMW * rates.heaterInputPerSecond / (heater.powerSource.consumptionKW / 1000);
  const inputs = layout.fuelRows.map((ty, index): PortSpec => ({
    id: `${id}-in-${fuelItemId}-${index + 1}`, itemId: fuelItemId, isFluid: false, laneCount: 2, side: 'left', offsetTile: ty,
    ratePerSec: fuelPerSecond * modules[index]!.generators.reduce((sum, count) => sum + count, 0) / generatorCount
  }));
  const waterFluid = heater.powerSource.inputFluidId!;
  const issues: ValidationIssue[] = [{
    code: 'POWER_SHORE', severity: 'warning', blockId: id,
    message: `Every ${pump.id} must stand on the shore with ${waterFluid} east of it; the map is not checked`
  }, {
    code: 'POWER_BOOTSTRAP', severity: 'warning', blockId: id,
    message: `${inserter.id} arms feed the heaters on the plant's own power: it starts on a powered network or once every ${heater.id} gets ${fuelItemId} by hand`
  }];
  // The catalog gives fuel values without fuel categories, so a nuclear cell looks like any other fuel.
  if (fuelItemId !== catalog.defaults?.fuelItemId) issues.push({
    code: 'POWER_FUEL_CATEGORY', severity: 'warning', blockId: id,
    message: `The catalog does not say which fuels ${heater.id} burns: check that it takes ${fuelItemId}`
  });
  const label = `Steam power ${Number(powerMW.toFixed(3))} MW`;
  requirePlaceable(surface, layout.grid.getEntities(), catalog);
  return {
    blueprint: withBlockPorts<WiredBlueprint>({
      id, label, width: layout.width, height: layout.height, entities: [...layout.grid.getEntities()], inputs, outputs: [],
      powerConnections: layout.powerConnections,
      description: [
        ...flowLines({ bring: inputs, get: `${Number(powerMW.toFixed(3))} MW` }),
        `${generatorCount} × ${generator.id} (${Number(capacityMW.toFixed(3))} MW), ${heaterCount} × ${heater.id}, ${moduleCount} × ${pump.id}.`,
        `${Number(powerMW.toFixed(3))} MW for the network and up to ${Number(ownUseMW.toFixed(4))} MW for its own arms: ${Number(fuelPerSecond.toFixed(4))} ${fuelItemId}/s, ${Number(waterPerSecond.toFixed(3))} ${waterFluid}/s.`,
        ...issues.map(({ message }) => `${message}.`)
      ].join('\n')
    }, catalog),
    heaterId: heater.id, generatorId: generator.id, pumpId: pump.id, inserterId: inserter.id, poleId: layout.pole.id,
    heaterCount, generatorCount, moduleCount, plannedMW: powerMW, ownUseMW, capacityMW,
    fuel: { itemId: fuelItemId, ratePerSecond: fuelPerSecond }, water: { fluidId: waterFluid, ratePerSecond: waterPerSecond },
    waterTiles: layout.waterTiles, issues
  };
}

interface PlantLayout {
  grid: TileGrid;
  pole: EntityPrototype;
  poleCount: number;
  width: number;
  height: number;
  /** Row of each module's fuel belt on the west edge. */
  fuelRows: number[];
  waterTiles: Array<{ tx: number; ty: number }>;
  powerConnections: Array<[number, number]>;
}

const directions = ['N', 'E', 'S', 'W'] as const satisfies readonly CardinalDir[];

/** Places the plant, or explains why these parts or this pole do not fit the column geometry. */
function layPlant(modules: readonly Module[], parts: Parts, pole: EntityPrototype, catalog: IGameDataCatalog): PlantLayout | string {
  const { heater, generator, pump, inserter, beltId } = parts;
  const heaterSize = getEntityFootprint(heater, 'N');
  const generatorSize = getEntityFootprint(generator, 'N');
  const column = heaterSize.width;
  if (generatorSize.width !== column) return `${generator.id} is not as wide as ${heater.id}`;
  for (const id of [inserter.id, beltId]) {
    const size = getEntityFootprint(catalog.getEntity(id), 'N');
    if (size.width !== 1 || size.height !== 1) return `${id} is not one tile`;
  }
  const heaterBoxes = rotatedBoxes(heater, 'N');
  const steam = heaterBoxes.find(({ side, role }) => side === 'N' && role === 'output');
  // Generators turned with the heater stay in line with it, so checking the 'N' orientation covers both halves.
  const waterWest = heaterBoxes.find(({ side, role }) => side === 'W' && role !== 'output');
  const waterEast = heaterBoxes.find(({ side, role }) => side === 'E' && role !== 'output');
  if (!steam || !waterWest || !waterEast || waterWest.dx !== 0 || waterEast.dx !== column - 1 || waterWest.dy !== waterEast.dy) {
    return `${heater.id} does not pass water sideways and give hot fluid at the top`;
  }
  const generatorBoxes = rotatedBoxes(generator, 'N');
  const intake = generatorBoxes.find(({ side, dx, dy }) => side === 'S' && dx === steam.dx && dy === generatorSize.height - 1);
  const through = generatorBoxes.find(({ side, dx, dy }) => side === 'N' && dx === steam.dx && dy === 0);
  const perHeater = Math.max(...modules.flatMap(({ generators }) => generators));
  if (!intake || (perHeater > 1 && !through)) return `${generator.id} does not take hot fluid in line with ${heater.id}`;
  const pumpDir = directions.find((dir) => rotatedBoxes(pump, dir).some(({ side, role }) => side === 'W' && role === 'output'));
  const waterTile = pumpDir && rotatedWaterTile(pump, pumpDir);
  if (!pumpDir || !waterTile || waterTile.dx < 1) return `${pump.id} cannot face west with water to the east`;

  /** A half sized for the most generators behind one of its heaters. */
  const halfFor = (generators: number): Half => ({
    height: 1 + heaterSize.height + generators * generatorSize.height + (generators > 1 ? 1 : 0),
    heaterRows: heaterSize.height,
    generatorOffsets: Array.from({ length: generators }, (_, index) =>
      heaterSize.height + index * generatorSize.height + (index > 0 ? 1 : 0)),
    ...(generators > 1 && { gapOffset: heaterSize.height + generatorSize.height })
  });
  /** Column offset of the hot fluid in each half: the arm and the gap pipe stand there, poles beside them. */
  const hotColumn = (dir: CardinalDir) => rotatedBoxes(heater, dir).find(({ role }) => role === 'output')!.dx;
  /** Water row of a heater relative to its top row. */
  const waterRow = (dir: CardinalDir) => rotatedBoxes(heater, dir).find(({ side, role }) => side === 'W' && role !== 'output')?.dy;
  if (waterRow('S') === undefined) return `${heater.id} does not pass water sideways when turned`;
  const lastColumns = Math.max(...modules.map(({ columns }) => columns));
  const pipeColumn = lastColumns * column;
  const width = pipeColumn + 2;
  const pipe = (catalog.listEntities?.() ?? []).find(isPipe);
  if (!pipe) return 'Catalog has no pipe';

  const grid = new TileGrid(catalog);
  const fuelRows: number[] = [];
  const waterTiles: Array<{ tx: number; ty: number }> = [];
  /** Pole rows and powered entities of each module, for the poles placed after all machines. */
  const plans: Array<{ rows: number[]; powered: PlacedEntity[] }> = [];
  let top = 0;
  for (const module of modules) {
    const upper = halfFor(Math.max(...module.generators.slice(0, module.upper)));
    const lower = module.lower ? halfFor(Math.max(...module.generators.slice(module.upper))) : undefined;
    const belt = top + upper.height;
    const moduleHeight = upper.height + 1 + (lower?.height ?? 0);
    const powered: PlacedEntity[] = [];
    const rows: number[] = [];
    const halves = [
      { dir: 'N' as const, sign: -1, half: upper, columns: Array.from({ length: module.upper }, (_, index) => index) },
      ...(lower ? [{ dir: 'S' as const, sign: 1, half: lower, columns: Array.from({ length: module.lower }, (_, index) => module.columns - 1 - index) }] : [])
    ];
    let slot = 0;
    for (const { dir, sign, half, columns } of halves) {
      // Row of the arms, the tile next to the belt; the heater's near edge touches it.
      const armRow = belt + sign;
      const near = (offset: number, size: number) => (sign < 0 ? armRow - offset - size : armRow + 1 + offset);
      rows.push(armRow);
      if (half.gapOffset !== undefined) rows.push(near(half.gapOffset, 1));
      const arm = hotColumn(dir);
      for (const index of columns) {
        const left = index * column;
        grid.place({ prototypeId: heater.id, tx: left, ty: near(0, half.heaterRows), dir });
        powered.push(grid.place({ prototypeId: inserter.id, tx: left + arm, ty: armRow, dir: sign < 0 ? 'S' : 'N' }));
        const generators = module.generators[slot++]!;
        for (let index = 0; index < generators; index++) {
          const offset = half.generatorOffsets[index]!;
          powered.push(grid.place({ prototypeId: generator.id, tx: left, ty: near(offset, generatorSize.height), dir }));
        }
        if (generators > 1) grid.place({ prototypeId: pipe.id, tx: left + arm, ty: near(half.gapOffset!, 1), dir: 'N' });
      }
    }
    for (let tx = 0; tx < module.columns * column; tx++) grid.place({ prototypeId: beltId, tx, ty: belt, dir: 'E' });
    fuelRows.push(belt);

    // Water: a pipe column from the upper heaters' water row past the belt row to the lower one, then along the belt
    // row to the pump on the east edge.
    const east = module.columns * column;
    const waterRows = [belt - 1 - upper.heaterRows + waterRow('N')!];
    if (module.lower) waterRows.push(belt + 2 + waterRow('S')!);
    const from = Math.min(...waterRows);
    const to = Math.max(belt, ...waterRows);
    for (let ty = from; ty <= to; ty++) grid.place({ prototypeId: pipe.id, tx: east, ty, dir: 'N' });
    for (let tx = east + 1; tx <= pipeColumn; tx++) grid.place({ prototypeId: pipe.id, tx, ty: belt, dir: 'N' });
    grid.place({ prototypeId: pump.id, tx: pipeColumn + 1, ty: belt, dir: pumpDir });
    waterTiles.push({ tx: pipeColumn + 1 + waterTile.dx, ty: belt + waterTile.dy });
    plans.push({ rows: rows.sort((a, b) => a - b), powered });
    top += moduleHeight;
  }
  const height = top;

  const poles = placePoles(pole, plans, grid, catalog, width, height);
  if (typeof poles === 'string') return poles;
  return {
    grid, pole, poleCount: poles.count, width, height, fuelRows, waterTiles, powerConnections: poles.connections
  };
}

interface Tile {
  tx: number;
  ty: number;
}

/**
 * Poles in the stamp's own rows: in each row from the west, every next pole stands as far east as it can while it powers
 * the westmost entity left and reaches the previous pole. Rows and modules are then joined by the fewest extra poles on
 * free tiles; that pass only links poles, it never has to power anything.
 */
function placePoles(
  pole: EntityPrototype, plans: ReadonlyArray<{ rows: readonly number[]; powered: readonly PlacedEntity[] }>, grid: TileGrid,
  catalog: IGameDataCatalog, width: number, height: number
): { count: number; connections: Array<[number, number]> } | string {
  const reach = pole.wireReach ?? 0;
  const near = (a: Tile, b: Tile) => (a.tx - b.tx) ** 2 + (a.ty - b.ty) ** 2 <= reach * reach + powerEpsilon;
  const placed: PlacedEntity[] = [];
  const wires = new Map<number, number>();
  const connections: Array<[number, number]> = [];
  const put = (tile: Tile) => {
    const entity = grid.place({ prototypeId: pole.id, ...tile, dir: 'N' });
    placed.push(entity);
    wires.set(entity.id, 0);
    return entity;
  };
  const wire = (a: PlacedEntity, b: PlacedEntity) => {
    connections.push([a.id, b.id]);
    wires.set(a.id, wires.get(a.id)! + 1);
    wires.set(b.id, wires.get(b.id)! + 1);
  };
  const powers = (tile: Tile, entity: PlacedEntity) => polePowers(pole, tile.tx, tile.ty, catalog.getEntity(entity.prototypeId), entity);
  /** Groups of poles that are already joined, in the order they must be linked. */
  const groups: PlacedEntity[][] = [];

  for (const { rows, powered } of plans) {
    const unpowered = new Set(powered);
    for (const ty of rows) {
      const free: Tile[] = [];
      for (let tx = 0; tx < width; tx++) if (grid.canPlace(pole.id, tx, ty, 'N')) free.push({ tx, ty });
      const group: PlacedEntity[] = [];
      for (;;) {
        const targets = [...unpowered].filter((entity) => free.some((tile) => powers(tile, entity)))
          .sort((a, b) => a.tx - b.tx || a.ty - b.ty);
        const [first] = targets;
        if (!first) break;
        const previous = group.at(-1);
        const [best] = free.filter((tile) => powers(tile, first) && (!previous || near(previous, tile)) && grid.canPlace(pole.id, tile.tx, tile.ty, 'N'))
          .sort((a, b) => b.tx - a.tx);
        if (!best) return `no ${pole.id} in row ${ty} powers ${first.prototypeId} at (${first.tx}, ${first.ty}) and reaches the previous pole`;
        const entity = put(best);
        if (previous) wire(previous, entity);
        group.push(entity);
        for (const target of targets) if (powers(best, target)) unpowered.delete(target);
      }
      if (group.length) groups.push(group);
    }
    const [left] = unpowered;
    if (left) return `no row of ${pole.id} powers ${left.prototypeId} at (${left.tx}, ${left.ty})`;
  }

  const joined: PlacedEntity[] = [...(groups[0] ?? [])];
  for (const group of groups.slice(1)) {
    const linked = bridge(joined, group, { reach, near, wires, width, height, canPlace: (tile) => grid.canPlace(pole.id, tile.tx, tile.ty, 'N') });
    if (!linked) return `${pole.id} wires cannot join the pole rows over free tiles`;
    let previous = linked.from;
    for (const tile of linked.path) {
      const entity = put(tile);
      wire(previous, entity);
      joined.push(entity);
      previous = entity;
    }
    wire(previous, linked.to);
    joined.push(...group);
  }
  return { count: placed.length, connections };
}

/**
 * The shortest chain of new poles on free tiles from a pole of `from` to a pole of `to`, by wire hops. Ties go to the
 * pole and tile that come first in row order, so the result does not depend on anything but the layout.
 */
function bridge(
  from: readonly PlacedEntity[], to: readonly PlacedEntity[],
  { reach, near, wires, width, height, canPlace }: {
    reach: number; near: (a: Tile, b: Tile) => boolean; wires: ReadonlyMap<number, number>; width: number; height: number;
    canPlace: (tile: Tile) => boolean;
  }
): { from: PlacedEntity; path: Tile[]; to: PlacedEntity } | undefined {
  const open = (entity: PlacedEntity) => wires.get(entity.id)! < maxCopperWiresPerPole;
  const order = (a: Tile, b: Tile) => a.ty - b.ty || a.tx - b.tx;
  const sources = from.filter(open).sort(order);
  const targets = to.filter(open).sort(order);
  for (const source of sources) {
    const target = targets.find((entity) => near(source, entity));
    if (target) return { from: source, path: [], to: target };
  }
  const span = Math.floor(reach);
  const seen = new Map<string, { parent?: Tile; source: PlacedEntity }>();
  let frontier: Array<Tile & { source: PlacedEntity }> = sources.map((source) => ({ tx: source.tx, ty: source.ty, source }));
  const startKeys = new Set(frontier.map(({ tx, ty }) => `${tx},${ty}`));
  while (frontier.length) {
    const next: Array<Tile & { source: PlacedEntity }> = [];
    for (const node of frontier) {
      for (let dy = -span; dy <= span; dy++) for (let dx = -span; dx <= span; dx++) {
        const tile = { tx: node.tx + dx, ty: node.ty + dy };
        const key = `${tile.tx},${tile.ty}`;
        if (tile.tx < 0 || tile.ty < 0 || tile.tx >= width || tile.ty >= height || seen.has(key) || startKeys.has(key)) continue;
        if (!near(node, tile) || !canPlace(tile)) continue;
        seen.set(key, { ...(!startKeys.has(`${node.tx},${node.ty}`) && { parent: { tx: node.tx, ty: node.ty } }), source: node.source });
        next.push({ ...tile, source: node.source });
      }
    }
    next.sort(order);
    for (const tile of next) {
      const target = targets.find((entity) => near(tile, entity));
      if (!target) continue;
      const path: Tile[] = [];
      for (let step: Tile | undefined = tile; step; step = seen.get(`${step.tx},${step.ty}`)!.parent) path.push({ tx: step.tx, ty: step.ty });
      return { from: tile.source, path: path.reverse(), to: target };
    }
    frontier = next;
  }
  return undefined;
}
