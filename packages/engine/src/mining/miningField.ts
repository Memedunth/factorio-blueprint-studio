import type {
  BeltTier, BlueprintInsertPlan, EntityPrototype, IGameDataCatalog, PlacedEntity, PortSpec, ResourcePrototype, ValidationIssue
} from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { isPipe } from '../grid/entityRoles.js';
import { flowLines, nameOfId, plainWords, rateWords } from '../naming/playerNames.js';
import { sumModules } from '../productionEffects.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import {
  drillOperationsPerSecond, drillRates, getMiningResource, miningAssumptions, miningProductivityBonus, MiningRequestError,
  poleCandidates, polePowers, rateEpsilon, rotatedDropTile, rotatedFluidBoxes, selectDrill
} from './miningModel.js';
import type { DrillModuleEffects, DrillRates, MiningDrill } from './miningModel.js';

/** At least one of `ratePerSecond` and `area` is required; with both, the rate must fit into the area. */
export interface MiningFieldRequest {
  resourceId: string;
  beltTier: BeltTier;
  /** Items per second the field must deliver. The smallest number of drills that gives it is placed. */
  ratePerSecond?: number;
  /** Largest blueprint in tiles. Without a rate the area is filled with drills. */
  area?: { width: number; height: number };
  /** Researched mining productivity levels. Defaults to 0. */
  productivityLevel?: number;
  /** Defaults to the fastest electric drill for the resource. */
  drillId?: string;
  /** Defaults to the one-tile pole that needs the fewest poles. */
  poleId?: string;
  /** A module item for every slot of every drill; without it the drills stand empty. */
  moduleId?: string;
  /**
   * Share of each mined product the deposit loses (`resource_drain_rate_percent / 100` of the drill: 0.5 for the big
   * mining drill of Space Age). `IGameDataCatalog` does not carry it yet, so the caller reads it from the dataset
   * (`drillResourceDrainShare` of `@fbs/data`). Without it the field reports no deposit drain.
   */
  resourceDrainShare?: number;
  /** Surface the field stands on: the resource must be one of its deposits and the drill must be placeable there. */
  surfaceId?: string;
}

export interface MiningField {
  blueprint: ReturnType<typeof withBlockPorts<WiredBlueprint>>;
  drillId: string;
  poleId: string;
  drillCount: number;
  /** Parallel belts; each carries one drill row per lane and has its own output port. */
  beltCount: number;
  ratePerDrill: number;
  /** What the ports promise: the requested rate, or everything the area gives. */
  plannedRatePerSecond: number;
  /** What the placed drills deliver when every one has ore, after the lane limits. */
  deliverableRatePerSecond: number;
  requiredFluid?: { fluidId: string; ratePerSecond: number };
  /** Tiles the drills mine, relative to the blueprint's top-left tile. */
  oreArea: { tx: number; ty: number; width: number; height: number };
  /** Module slots of one drill and the module in them. */
  moduleSlots: number;
  moduleId?: string;
  /** Ore the deposit loses per second with every drill working; only with `resourceDrainShare` in the request. */
  drainPerSecond?: number;
  /** Warnings about what is assumed and not modelled; the description repeats them. */
  issues: ValidationIssue[];
}

/**
 * Rows with a drill on either side of one belt, counted from the output edge: `west` loads the right lane of a belt
 * running south, `east` the left one. Both lists ascend, and one of them may be empty.
 */
export interface DrillLine {
  west: readonly number[];
  east: readonly number[];
}

const ceil = (value: number) => Math.ceil(value - rateEpsilon);
const rowsUpTo = (count: number) => Array.from({ length: count }, (_, row) => row);

/** What every field of one drill, belt and module has in common, whatever its shape. */
export interface DrillPattern {
  id: string;
  request: FieldOptions;
  resource: ResourcePrototype;
  drill: MiningDrill;
  poles: EntityPrototype[];
  bonus: number;
  modules: DrillModuleEffects;
  items?: BlueprintInsertPlan[];
  rates: DrillRates;
  laneCapacity: number;
  /** More drills than this on a lane only wait for a gap on it. */
  usefulRows: number;
  /** Tiles of a drill across the belt and along it; drills stand shoulder to shoulder. */
  depth: number;
  pitch: number;
  lineWidth: number;
  /** Rows of pipe above the drills and of poles below them. */
  headerHeight: number;
  bridgeHeight: number;
  deliver(lines: readonly DrillLine[]): number;
}

export type FieldOptions = Omit<MiningFieldRequest, 'ratePerSecond' | 'area'>;

export function drillPattern(request: FieldOptions, catalog: IGameDataCatalog): DrillPattern {
  const { resourceId, beltTier } = request;
  const resource = getMiningResource(catalog, resourceId);
  const surface = request.surfaceId === undefined ? undefined : catalog.getSurface?.(request.surfaceId);
  if (request.surfaceId !== undefined && !surface) {
    throw new MiningRequestError('MINING_UNKNOWN_SURFACE', `Catalog has no surface ${request.surfaceId}`);
  }
  if (surface && !surface.resourceIds.includes(resourceId)) {
    throw new MiningRequestError('MINING_SURFACE_RESOURCE', `${surface.id} has no ${resourceId} deposits`);
  }
  const drill = selectDrill(catalog, resource, request.drillId, surface?.properties);
  if (!drill.mining.dropTile) {
    throw new MiningRequestError('MINING_FLUID_RESOURCE', `${resourceId} is a fluid: place its wells with buildWellField`);
  }
  const bonus = miningProductivityBonus(catalog, request.productivityLevel ?? 0);
  const { items, effects: modules } = drillModules(catalog, drill, request.moduleId);
  const drainShare = request.resourceDrainShare;
  if (drainShare !== undefined && !(Number.isFinite(drainShare) && drainShare >= 0)) {
    throw new MiningRequestError('MINING_INVALID_REQUEST', `resourceDrainShare must be a non-negative number, got ${drainShare}`);
  }
  const rates = drillRates(drill, resource, bonus, 1, modules);
  const laneCapacity = catalog.getBeltThroughput(beltTier) / 2;
  const { width: depth, height: pitch } = getEntityFootprint(drill, 'E');
  const belt = getEntityFootprint(catalog.getEntity(catalog.getBeltEntityId(beltTier)), 'S');
  const lineWidth = 2 * depth + belt.width;
  const poles = poleCandidates(catalog, request.poleId);
  const lane = (rows: readonly number[]) => Math.min(rows.length * rates.outputPerSecond, laneCapacity);
  return {
    id: `${resourceId}-mining`, request, resource, drill, poles, bonus, modules, ...(items && { items }), rates, laneCapacity,
    usefulRows: ceil(laneCapacity / rates.outputPerSecond), depth, pitch, lineWidth,
    headerHeight: resource.requiredFluid ? 1 : 0,
    // Lines wider than every pole's wire join through one pole each in a row below the drills (the big mining drill).
    bridgeHeight: lineWidth > Math.max(...poles.map(({ wireReach }) => wireReach ?? 0)) ? 1 : 0,
    deliver: (lines) => lines.reduce((sum, { west, east }) => sum + lane(west) + lane(east), 0)
  };
}

/**
 * A field of electric drills. Each line is a belt running south with a drill row on either side; the rows load one
 * lane each. Drills stand shoulder to shoulder, so poles go into the belt column, where a one-tile underground belt
 * passes below them, and the drills' own fluid connections chain the required fluid from drill to drill.
 */
export function buildMiningField(request: MiningFieldRequest, catalog: IGameDataCatalog): MiningField {
  const { ratePerSecond, area, beltTier } = request;
  for (const [name, value] of Object.entries({ ratePerSecond, width: area?.width, height: area?.height })) {
    if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
      throw new MiningRequestError('MINING_INVALID_REQUEST', `${name} must be a positive number, got ${value}`);
    }
  }
  if (ratePerSecond === undefined && !area) throw new MiningRequestError('MINING_INVALID_REQUEST', 'A mining field needs a rate or an area');

  const pattern = drillPattern(request, catalog);
  const { id, rates, laneCapacity, usefulRows, pitch, lineWidth, headerHeight, bridgeHeight, deliver } = pattern;
  const areaRows = area ? Math.floor((area.height - headerHeight - bridgeHeight) / pitch) : Infinity;
  const areaLines = area ? Math.floor(area.width / lineWidth) : Infinity;
  if (areaRows < 1 || areaLines < 1) {
    const least = { width: lineWidth, height: pitch + headerHeight + bridgeHeight };
    throw new MiningRequestError(ratePerSecond === undefined ? 'MINING_AREA_BELOW_MINIMUM' : 'MINING_AREA_TOO_SMALL',
      `Area ${area!.width}×${area!.height} does not fit one line of ${least.width}×${least.height} tiles`, least);
  }
  const rows = Math.min(usefulRows, areaRows);

  let lines: DrillLine[];
  if (ratePerSecond === undefined) {
    lines = Array.from({ length: areaLines }, () => ({ west: rowsUpTo(rows), east: rowsUpTo(rows) }));
  } else {
    const beltCount = Math.max(1, ceil(ratePerSecond / (2 * Math.min(rows * rates.outputPerSecond, laneCapacity))));
    if (beltCount > areaLines) {
      throw new MiningRequestError('MINING_AREA_TOO_SMALL',
        `${ratePerSecond}/s needs ${beltCount} belts of drills, area ${area!.width}×${area!.height} fits ${areaLines}`);
    }
    const spread = (drills: number) => Array.from({ length: beltCount }, (_, index): DrillLine => {
      const count = Math.floor(drills / beltCount) + Number(index < drills % beltCount);
      return { west: rowsUpTo(Math.ceil(count / 2)), east: rowsUpTo(Math.floor(count / 2)) };
    });
    let drills = Math.max(1, ceil(ratePerSecond / rates.outputPerSecond));
    lines = spread(drills);
    while (deliver(lines) < ratePerSecond - rateEpsilon) lines = spread(++drills);
  }
  const planned = ratePerSecond ?? deliver(lines);
  const [layout] = layPattern(pattern, lines, catalog);
  const issues = patternIssues(pattern, lines, catalog);
  if (ratePerSecond === undefined && areaRows > usefulRows) {
    issues.push({
      code: 'MINING_BELT_LIMITED', severity: 'warning', blockId: id,
      message: `${usefulRows} drills fill a ${beltTier} belt lane: lines stop at ${usefulRows * pitch} of ${area!.height} tiles, a faster belt mines more`
    });
  }
  const field = finishField(pattern, lines, layout!, planned, issues, catalog);
  const margin = (pattern.drill.mining.areaSize - pitch) / 2;
  const minedRows = Math.max(...lines.map(({ west, east }) => Math.max(west.length, east.length)));
  return {
    ...field, oreArea: { tx: -margin, ty: headerHeight - margin, width: field.blueprint.width + 2 * margin, height: minedRows * pitch + 2 * margin }
  };
}

const drillsOf = (lines: readonly DrillLine[]) => lines.reduce((sum, { west, east }) => sum + west.length + east.length, 0);

/** The deposit loses the mined amount without productivity, scaled by the drill's drain share. */
export function drainOf({ request, resource, drill, modules }: DrillPattern, lines: readonly DrillLine[]): number | undefined {
  return request.resourceDrainShare === undefined ? undefined
    : drillsOf(lines) * drillOperationsPerSecond(drill, resource, modules) * resource.results[0]!.amount * request.resourceDrainShare;
}

export const patternIssues = (pattern: DrillPattern, lines: readonly DrillLine[], catalog: IGameDataCatalog): ValidationIssue[] =>
  miningAssumptions(catalog, pattern.id, pattern.resource, pattern.drill, drainOf(pattern, lines));

/** The layouts of the lines with every pole that fits, the one with the fewest poles first. */
export function layPattern(pattern: DrillPattern, lines: readonly DrillLine[], catalog: IGameDataCatalog): FieldLayout[] {
  const failures: string[] = [];
  const layouts = pattern.poles.flatMap((pole) => {
    const layout = layField(pattern, lines, pole, catalog);
    if (typeof layout !== 'string') return [layout];
    failures.push(layout);
    return [];
  });
  if (!layouts.length) throw new MiningRequestError('MINING_POLE_UNSUITABLE', failures.join('; '));
  return layouts.sort((a, b) => a.poleCount - b.poleCount || (a.pole.id < b.pole.id ? -1 : 1));
}

/** The blueprint of a layout with its ports, rates and description. */
export function finishField(
  pattern: DrillPattern, lines: readonly DrillLine[], layout: FieldLayout, planned: number, issues: ValidationIssue[], catalog: IGameDataCatalog
): Omit<MiningField, 'oreArea'> {
  const { id, request, resource, drill, bonus, modules, rates, deliver } = pattern;
  const { moduleId, resourceDrainShare: drainShare } = request;
  const { grid, pole, beltColumns, powerConnections, fluidColumn } = layout;
  const { width, height } = grid.getBounds();
  const deliverable = deliver(lines);
  const product = resource.results[0]!.itemId;
  const outputs = lines.map((line, index): PortSpec => ({
    id: `${id}-out-${index + 1}`, itemId: product, isFluid: false, laneCount: 1, side: 'bottom', offsetTile: beltColumns[index]!,
    ratePerSec: planned * deliver([line]) / deliverable
  }));
  const drillCount = drillsOf(lines);
  const requiredFluid = resource.requiredFluid && { fluidId: resource.requiredFluid.fluidId, ratePerSecond: drillCount * rates.fluidPerSecond };
  const inputs: PortSpec[] = requiredFluid ? [{
    id: `${id}-in-${requiredFluid.fluidId}`, itemId: requiredFluid.fluidId, isFluid: true, laneCount: 1,
    side: 'top', offsetTile: fluidColumn!, ratePerSec: requiredFluid.ratePerSecond
  }] : [];
  const drainPerSecond = drainOf(pattern, lines);
  const extras = [
    ...(moduleId === undefined ? [] : [`${drill.moduleSlots} × ${moduleId} in every drill`]),
    ...(drainPerSecond === undefined || drainShare === 1 ? [] : [`resource drain ${Math.round(100 * drainShare!)}%`])
  ];
  return {
    blueprint: withBlockPorts<WiredBlueprint>({
      id, label: `${nameOfId(product)} mining ${rateWords(planned)}`, width, height, entities: [...grid.getEntities()], inputs, outputs, powerConnections,
      description: plainWords([
        ...flowLines({ bring: inputs, get: outputs }),
        `${drillCount} × ${drill.id}, ${lines.length} × ${request.beltTier} belt, up to ${Number(deliverable.toFixed(3))}/s, mining productivity +${Math.round(100 * (bonus + modules.productivity))}%${extras.map((extra) => `, ${extra}`).join('')}.`,
        ...issues.map(({ message }) => `${message}.`)
      ].join('\n'), catalog)
    }, catalog),
    drillId: drill.id, poleId: pole.id, drillCount, beltCount: lines.length, ratePerDrill: rates.outputPerSecond,
    plannedRatePerSecond: planned, deliverableRatePerSecond: deliverable, ...(requiredFluid && { requiredFluid }),
    moduleSlots: drill.moduleSlots ?? 0, ...(moduleId !== undefined && { moduleId }),
    ...(drainPerSecond !== undefined && { drainPerSecond }),
    issues
  };
}

/** The module plan of one drill and the effects of its slots, or no modules. */
function drillModules(catalog: IGameDataCatalog, drill: MiningDrill, moduleId: string | undefined): {
  items?: BlueprintInsertPlan[]; effects: DrillModuleEffects;
} {
  if (moduleId === undefined) return { effects: { speed: 0, productivity: 0 } };
  const slots = drill.moduleSlots ?? 0;
  if (!slots || drill.moduleInventory === undefined) {
    throw new MiningRequestError('MINING_MODULES_UNSUPPORTED', `${drill.id} has no module slots`);
  }
  if (!catalog.getModuleEffects?.(moduleId)) throw new MiningRequestError('MINING_MODULES_UNSUPPORTED', `Catalog has no module ${moduleId}`);
  const inventory = drill.moduleInventory;
  const items: BlueprintInsertPlan[] = [{
    id: { name: moduleId }, items: { in_inventory: Array.from({ length: slots }, (_, stack) => ({ inventory, stack })) }
  }];
  const { speed, productivity } = sumModules(catalog, drill, items);
  return { items, effects: { speed, productivity } };
}

export interface FieldLayout {
  grid: TileGrid;
  pole: EntityPrototype;
  poleCount: number;
  beltColumns: number[];
  powerConnections: Array<[number, number]>;
  /** Column of the fluid port on the top edge. */
  fluidColumn?: number;
  /** Rows below the lowest drill. */
  bridgeHeight: number;
}

/** Places the field, or explains why this pole does not fit the drill spacing. */
function layField(
  { id, request: { beltTier }, drill, depth, pitch, lineWidth, headerHeight, bridgeHeight: bridgeAllowed, items }: DrillPattern,
  lines: readonly DrillLine[], pole: EntityPrototype, catalog: IGameDataCatalog
): FieldLayout | string {
  const beltId = catalog.getBeltEntityId(beltTier);
  const undergroundId = catalog.getUndergroundBeltEntityId(beltTier);
  const beltTile = getEntityFootprint(catalog.getEntity(beltId), 'S');
  if (beltTile.width !== 1 || beltTile.height !== 1) return `${beltId} is not a one-tile belt`;
  if ((catalog.getEntity(undergroundId).maxUndergroundDistance ?? 0) < 1) return `${undergroundId} cannot pass below a pole`;
  const westDrop = rotatedDropTile(drill, 'E');
  const eastDrop = rotatedDropTile(drill, 'W');
  if (westDrop.dx !== depth || eastDrop.dx !== -1) return `${drill.id} does not drop onto the neighbouring belt`;
  const dropRows = new Set([westDrop.dy, eastDrop.dy]);

  const rowsOf = ({ west, east }: DrillLine) => Math.max(...west, ...east) + 1;
  const maxRows = Math.max(...lines.map(rowsOf));
  const reach = pole.wireReach ?? 0;
  const bridge = lines.length > 1 && lineWidth > reach;
  if (bridge && !bridgeAllowed) return `${pole.id} wires reach ${reach} tiles, lines are ${lineWidth} apart`;
  // A bridge pole stands in the row below the drills, in the last column of a line: `depth` tiles from its own belt
  // column and `depth + 1` from the next one.
  const bridgeHeight = bridge ? 1 : 0;
  const bridgeSpan = depth + 1;
  if (bridge && bridgeSpan > reach) return `${pole.id} wires reach ${reach} tiles, a bridge pole needs ${bridgeSpan}`;
  const height = headerHeight + maxRows * pitch + bridgeHeight;
  const drillTop = (row: number) => height - bridgeHeight - (row + 1) * pitch;

  // From the output up: each pole stands as far as it can while the first unpowered row stays covered.
  const poleRows: Array<{ ty: number; firstRow: number }> = [];
  for (let row = 0; row < maxRows;) {
    const below = poleRows.at(-1)?.ty;
    let best: number | undefined;
    for (let ty = below === undefined ? height - 3 : below - 3; ty >= headerHeight; ty--) {
      if (below !== undefined && below - ty > reach) break;
      // The first pole of every line must reach the bridge poles on both sides.
      if (bridge && below === undefined && bridgeSpan ** 2 + (height - 1 - ty) ** 2 > reach ** 2) break;
      if (!polePowers(pole, depth, ty, drill, { tx: 0, ty: drillTop(row), dir: 'E' })) {
        if (ty < drillTop(row)) break;
        continue;
      }
      if (!dropRows.has((ty - headerHeight) % pitch)) best = ty;
    }
    if (best === undefined) return `${pole.id} cannot power drills ${pitch} tiles apart from the belt column`;
    poleRows.push({ ty: best, firstRow: row });
    while (row < maxRows && polePowers(pole, depth, best, drill, { tx: 0, ty: drillTop(row), dir: 'E' })) row++;
  }

  // A line needs the poles of its own rows only, but neighbours share one: the wire between them runs along that row.
  const poleOf = (row: number) => poleRows.filter(({ firstRow }) => firstRow <= row).length - 1;
  const spans = lines.map((line) => ({ first: bridge ? 0 : poleOf(Math.min(...line.west, ...line.east)), last: poleOf(rowsOf(line) - 1) }));
  for (const [index, span] of spans.entries()) {
    const before = spans[index - 1];
    if (!before) continue;
    // Below its drills a line still has its belt, so its poles can go on down to those of the neighbour.
    span.first = Math.min(span.first, before.last);
    before.first = Math.min(before.first, span.last);
  }

  const grid = new TileGrid(catalog);
  const powerConnections: Array<[number, number]> = [];
  const beltColumns: number[] = [];
  const fluidTops: Array<{ tx: number; ty: number }> = [];
  /** Tiles of the fluid chain between drills that do not touch. */
  const fluidGaps: Array<{ tx: number; ty: number }> = [];
  const linePoles = new Map<string, PlacedEntity>();
  // Without drills west of its belt the first line starts at the belt: the blueprint has no empty columns.
  const indent = lines[0]!.west.length ? 0 : depth;
  for (const [index, line] of lines.entries()) {
    const left = index * lineWidth - indent;
    const beltColumn = left + depth;
    beltColumns.push(beltColumn);
    let firstDrop = height;
    for (const [rows, tx, dir, drop] of [[line.west, left, 'E', westDrop], [line.east, beltColumn + 1, 'W', eastDrop]] as const) {
      for (const row of [...rows].reverse()) {
        grid.place({ prototypeId: drill.id, tx, ty: drillTop(row), dir, ...(items && { items: structuredClone(items) }) });
      }
      const last = rows.at(-1);
      if (last === undefined) continue;
      firstDrop = Math.min(firstDrop, drillTop(last) + drop.dy);
      if (!headerHeight) continue;
      const boxes = rotatedFluidBoxes(drill, dir);
      const intake = boxes.find(({ side }) => side === 'N');
      if (!intake || !boxes.some(({ side, dx }) => side === 'S' && dx === intake.dx)) return `${drill.id} does not pass fluid to the next drill`;
      fluidTops.push({ tx: tx + intake.dx, ty: drillTop(last) });
      for (const [below, row] of rows.entries()) {
        for (let ty = drillTop(row) - 1; below + 1 < rows.length && ty >= drillTop(rows[below + 1]!) + pitch; ty--) fluidGaps.push({ tx: tx + intake.dx, ty });
      }
    }

    const { first, last } = spans[index]!;
    const before = spans[index - 1];
    const shared = before && Math.max(first, before.first);
    const poleTiles = new Set(poleRows.slice(first, last + 1).map(({ ty }) => ty));
    for (let ty = firstDrop; ty < height; ty++) {
      if (poleTiles.has(ty)) continue;
      const entrance = poleTiles.has(ty + 1);
      // A pole above the first drop tile needs no tunnel: the belt starts below it.
      const exit = poleTiles.has(ty - 1) && ty - 1 > firstDrop;
      if (entrance || exit) grid.place({ prototypeId: undergroundId, tx: beltColumn, ty, dir: 'S', undergroundType: entrance ? 'input' : 'output' });
      else grid.place({ prototypeId: beltId, tx: beltColumn, ty, dir: 'S' });
    }
    for (let at = first; at <= last; at++) {
      const placed = grid.place({ prototypeId: pole.id, tx: beltColumn, ty: poleRows[at]!.ty, dir: 'N' });
      linePoles.set(`${index}:${at}`, placed);
      const below = linePoles.get(`${index}:${at - 1}`);
      if (below) powerConnections.push([below.id, placed.id]);
      if (at !== shared) continue;
      const neighbour = linePoles.get(`${index - 1}:${at}`)!;
      if (bridge) {
        const link = grid.place({ prototypeId: pole.id, tx: left - 1, ty: height - 1, dir: 'N' });
        powerConnections.push([neighbour.id, link.id], [link.id, placed.id]);
      } else powerConnections.push([neighbour.id, placed.id]);
    }
  }

  if (headerHeight) {
    const pipe = (catalog.listEntities?.() ?? []).find(isPipe);
    if (!pipe) return `Catalog has no pipe for ${id}`;
    for (let tx = fluidTops[0]!.tx; tx <= fluidTops.at(-1)!.tx; tx++) grid.place({ prototypeId: pipe.id, tx, ty: 0, dir: 'N' });
    for (const { tx, ty: top } of fluidTops) {
      for (let ty = 1; ty < top; ty++) grid.place({ prototypeId: pipe.id, tx, ty, dir: 'N' });
    }
    for (const { tx, ty } of fluidGaps) grid.place({ prototypeId: pipe.id, tx, ty, dir: 'N' });
  }
  return {
    grid, pole, beltColumns, powerConnections, bridgeHeight, poleCount: grid.getEntities().filter(({ prototypeId }) => prototypeId === pole.id).length,
    ...(fluidTops.length > 0 && { fluidColumn: fluidTops[0]!.tx })
  };
}
