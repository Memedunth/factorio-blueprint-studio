import type { EntityPrototype, IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { flowLines, nameOfId, plainWords } from '../naming/playerNames.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { poleCoversEntity } from '../validators/powerCoverageRule.js';
import { ValidationPipeline } from '../validators/validationPipeline.js';
import { powerSurface, requirePlaceable, surfaceDayCycle } from './powerSurface.js';
import { isAccumulatorProfile, selectAccumulator, solarOutput } from './solarModel.js';
import type { SolarDayCycle } from './solarModel.js';
import { PowerRequestError } from './steamModel.js';

/** Lightning of a surface and what catches it; the catalog carries none of it (`lightningPlantData` of `@fbs/data`). */
export interface LightningPlantData {
  surfaceId: string;
  strikesPerChunkPerTick: number;
  multiplierAtDay: number;
  multiplierAtNight: number;
  strikeMJ: number;
  attractors: ReadonlyArray<LightningAttractor>;
}

export interface LightningAttractor {
  entityId: string;
  rangeTiles: number;
  capturedMJ: number;
  bufferMJ: number;
  drainMJPerTick: number;
}

export interface LightningPlantRequest {
  /** Constant power for the network, day and night, MW. */
  powerMW: number;
  data: LightningPlantData;
  /** Defaults to the attractor with the longest range. */
  attractorId?: string;
  accumulatorId?: string;
  poleId?: string;
}

export interface LightningPlant {
  blueprint: ReturnType<typeof withBlockPorts<WiredBlueprint>>;
  surfaceId: string;
  attractorId: string;
  accumulatorId: string;
  poleId: string;
  attractorCount: number;
  accumulatorCount: number;
  plannedMW: number;
  /** Mean strikes the attractors take in one night. */
  strikesPerDay: number;
  /** What the attractors catch on average before their drain, MW. */
  caughtMW: number;
  storageMJ: number;
  dayCycle: SolarDayCycle;
  issues: ValidationIssue[];
}

/** Every building but the panels of the network stands on two-tile slots. */
const slot = 2;
const chunkTiles = 32 * 32;
const ticksPerSecond = 60;
/** The balance is played in this many runs, each of so many nights in steps of so many ticks and from full accumulators. */
const playedRuns = 32;
const playedNights = 200;
const stepTicks = 10;
/** The least charge the accumulators may fall to in the played nights, of their capacity. */
const chargeReserve = 0.1;
/**
 * Share of the geometric strikes the plant counts on. In the game four fields of attractors took 96–100 % of them over
 * 12 nights (stand run kinds-lightning, Factorio 2.1.28); the rest is a margin for a poor run of nights.
 */
const countedStrikes = 0.9;
const maxBlocks = 200;

/** Tiles from which a strike goes to one of the attractors: the union of their circles. */
function catchmentTiles(centres: ReadonlyArray<{ x: number; y: number }>, range: number): number {
  const rows = new Map<number, Array<[number, number]>>();
  for (const { x, y } of centres) {
    for (let ty = Math.floor(y - range); ty <= Math.ceil(y + range); ty++) {
      const dy = ty + 0.5 - y;
      const rest = range * range - dy * dy;
      if (rest <= 0) continue;
      const half = Math.sqrt(rest);
      const row = rows.get(ty) ?? [];
      rows.set(ty, row);
      row.push([Math.ceil(x - half - 0.5), Math.floor(x + half - 0.5)]);
    }
  }
  let tiles = 0;
  for (const spans of rows.values()) {
    let last = -Infinity;
    for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
      if (to <= last) continue;
      tiles += to - Math.max(from, last + 1) + 1;
      last = to;
    }
  }
  return tiles;
}

interface Balance {
  attractor: LightningAttractor;
  attractors: number;
  accumulators: number;
  strikesPerDay: number;
  powerMW: number;
}

/**
 * Plays the nights: strikes come at random with the darkness of the hour, each fills one attractor's buffer, the buffer
 * drains every tick, and accumulators take from it no faster than their own limit, so a strike is shared between them and
 * the drain. The random numbers of a run are a fixed sequence, set by its number: the same plant always gets the same
 * answer. Returns the least charge the accumulators had, in MJ, or undefined when the load was not covered.
 */
function playRun(balance: Balance, data: LightningPlantData, cycle: SolarDayCycle, storage: { capacityMJ: number; flowMW: number }, run: number): number | undefined {
  const { attractor, attractors, accumulators, strikesPerDay, powerMW } = balance;
  const seconds = stepTicks / ticksPerSecond;
  const steps = Math.round(cycle.dayLengthSec / seconds);
  const dark = Array.from({ length: steps }, (_, step) => 1 - solarOutput((step + 0.5) / steps, cycle));
  const weights = dark.map((darkness) => data.multiplierAtDay + (data.multiplierAtNight - data.multiplierAtDay) * darkness);
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  const capacity = accumulators * storage.capacityMJ;
  const flow = accumulators * storage.flowMW * seconds;
  const load = powerMW * seconds;
  const drain = attractor.drainMJPerTick * stepTicks;
  const buffers = new Float64Array(attractors);
  let active: number[] = [];
  let charge = capacity;
  let least = capacity;
  let seed = run;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  for (let night = 0; night < playedNights; night++) {
    for (let step = 0; step < steps; step++) {
      // Several strikes may fall in one step on a large plant: whole ones for sure, the rest by chance.
      const expected = strikesPerDay * weights[step]! / weightSum;
      const strikes = Math.floor(expected) + Number(random() < expected - Math.floor(expected));
      for (let strike = 0; strike < strikes; strike++) {
        const index = Math.floor(random() * attractors);
        if (buffers[index] === 0) active.push(index);
        buffers[index] = Math.min(attractor.bufferMJ, buffers[index]! + attractor.capturedMJ);
      }
      let stored = 0;
      for (const index of active) {
        buffers[index] = Math.max(0, buffers[index]! - drain);
        stored += buffers[index]!;
      }
      const room = Math.min(flow, capacity - charge) + load;
      const taken = Math.min(stored, room);
      if (active.length) {
        const kept = stored > 0 ? 1 - taken / stored : 0;
        for (const index of active) buffers[index]! *= kept;
        active = active.filter((index) => {
          if (buffers[index]! > 1e-6) return true;
          buffers[index] = 0;
          return false;
        });
      }
      const net = taken - load;
      if (net < 0 && (-net > flow || charge + net < 0)) return undefined;
      charge += net;
      if (charge < least) least = charge;
    }
  }
  return least;
}

/**
 * The least charge over all runs, or undefined when the load was not covered in one of them or the charge fell below
 * `reserveMJ`. One sequence is not enough: a plant sized to just pass it runs empty in others.
 */
function playNights(
  balance: Balance, data: LightningPlantData, cycle: SolarDayCycle, storage: { capacityMJ: number; flowMW: number }, reserveMJ = 0
): number | undefined {
  let least = Infinity;
  for (let run = 1; run <= playedRuns; run++) {
    const charge = playRun(balance, data, cycle, storage, run);
    if (charge === undefined || charge < reserveMJ) return undefined;
    least = Math.min(least, charge);
  }
  return least;
}

function nightShare(data: LightningPlantData, cycle: SolarDayCycle): number {
  const samples = 1000;
  let sum = 0;
  for (let index = 0; index < samples; index++) {
    sum += data.multiplierAtDay + (data.multiplierAtNight - data.multiplierAtDay) * (1 - solarOutput((index + 0.5) / samples, cycle));
  }
  return sum / samples;
}

const strikesOn = (tiles: number, data: LightningPlantData, cycle: SolarDayCycle): number =>
  countedStrikes * tiles / chunkTiles * data.strikesPerChunkPerTick * cycle.dayLengthSec * ticksPerSecond * nightShare(data, cycle);

/** Widest cell of an attractor, in slots: its corner is in range even when the attractor stands one slot off the centre. */
function cellSlots(range: number): number {
  let half = 0;
  while ((half + 1 + slot) ** 2 + (half + 1) ** 2 <= range * range) half++;
  return half;
}

interface Shape {
  width: number;
  height: number;
  attractors: Array<{ x: number; y: number }>;
  /** Free slots, row by row. */
  free: Array<{ x: number; y: number }>;
}

function shapeOf(blocksX: number, blocksY: number, pitch: number, columns: number, rows: number): Shape {
  const width = blocksX * pitch;
  const height = blocksY * pitch;
  const middle = (pitch - 1) / 2;
  const isPole = (x: number, y: number) => x % pitch === middle && y % pitch === middle;
  const attractors = Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, column) => {
    const x = Math.floor((2 * column + 1) * width / (2 * columns));
    const y = Math.floor((2 * row + 1) * height / (2 * rows));
    return { x: isPole(x, y) ? x + 1 : x, y };
  })).flat();
  const taken = new Set(attractors.map(({ x, y }) => `${x},${y}`));
  const free = Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => ({ x, y }))).flat()
    .filter(({ x, y }) => !isPole(x, y) && !taken.has(`${x},${y}`));
  return { width, height, attractors, free };
}

/**
 * A field of accumulators with lightning attractors in it, every building on a grid of two-tile slots: a pole in the
 * middle of each square block as wide as its supply area, attractors in the middle of equal cells no wider than their
 * range allows, so no tile of the plant can be struck, accumulators everywhere else. Accumulators do two jobs, they carry
 * the network through the day without strikes and they empty the attractor before its drain does, so the smallest field
 * that plays all nights without a brownout is taken.
 */
export function buildLightningPlant(request: LightningPlantRequest, catalog: IGameDataCatalog): LightningPlant {
  const { powerMW, data } = request;
  if (!(Number.isFinite(powerMW) && powerMW > 0)) throw new PowerRequestError('POWER_INVALID_REQUEST', `powerMW must be a positive number, got ${powerMW}`);
  const surface = powerSurface(catalog, data.surfaceId)!;
  const dayCycle = surfaceDayCycle(surface);
  const attractor = request.attractorId === undefined ? data.attractors[0] : data.attractors.find(({ entityId }) => entityId === request.attractorId);
  if (!attractor) throw new PowerRequestError('POWER_ATTRACTOR_UNSUITABLE', `${request.attractorId ?? 'No entity'} takes no lightning on ${surface.id}`);
  const accumulator = selectAccumulator(catalog, request.accumulatorId);
  const { pole, pitch } = selectFieldPole(catalog, request.poleId);
  for (const prototype of [catalog.getEntity(attractor.entityId), accumulator]) {
    const { width, height } = getEntityFootprint(prototype, 'N');
    if (width > slot || height > slot) throw new PowerRequestError('POWER_ATTRACTOR_UNSUITABLE', `${prototype.id} is larger than ${slot}×${slot}`);
  }
  const storage = storageOf(accumulator);
  // An attractor of one tile stands in the corner of its slot: its circle is not around the middle of the slot.
  const attractorSize = getEntityFootprint(catalog.getEntity(attractor.entityId), 'N');
  const cell = cellSlots(attractor.rangeTiles);
  const daySeconds = dayCycle.dayLengthSec;
  const balance = (shape: Shape, accumulators: number): Balance => {
    const centres = shape.attractors.map(({ x, y }) => ({ x: slot * x + attractorSize.width / 2, y: slot * y + attractorSize.height / 2 }));
    return {
      attractor, attractors: centres.length, accumulators, powerMW, strikesPerDay: strikesOn(catchmentTiles(centres, attractor.rangeTiles), data, dayCycle)
    };
  };
  const holds = (shape: Shape, accumulators: number): boolean =>
    playNights(balance(shape, accumulators), data, dayCycle, storage, chargeReserve * accumulators * storage.capacityMJ) !== undefined;

  const sizes = Array.from({ length: maxBlocks }, (_, x) => Array.from({ length: x + 1 }, (_, y) => ({ blocksX: x + 1, blocksY: y + 1 }))).flat()
    .filter(({ blocksX, blocksY }) => blocksX * blocksY <= maxBlocks && blocksX <= Math.max(2, 2 * blocksY))
    .sort((a, b) => a.blocksX * a.blocksY - b.blocksX * b.blocksY || a.blocksX - b.blocksX);
  let chosen: { shape: Shape; accumulators: number } | undefined;
  for (const { blocksX, blocksY } of sizes) {
    const columns = Math.ceil(blocksX * pitch / cell);
    const rows = Math.ceil(blocksY * pitch / cell);
    for (const [dx, dy] of [[0, 0], [1, 0], [1, 1]] as const) {
      const shape = shapeOf(blocksX, blocksY, pitch, columns + dx, rows + dy);
      const { strikesPerDay } = balance(shape, shape.free.length);
      // What no order of strikes can mend: too little energy in a day, or too little storage for the hours without strikes.
      if (strikesPerDay * attractor.capturedMJ < powerMW * daySeconds) continue;
      if (shape.free.length * storage.capacityMJ < powerMW * daySeconds * (1 - dayCycle.dawn + dayCycle.dusk)) continue;
      if (!holds(shape, shape.free.length)) continue;
      let low = 1;
      let high = shape.free.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (holds(shape, middle)) high = middle;
        else low = middle + 1;
      }
      chosen = { shape, accumulators: high };
      break;
    }
    if (chosen) break;
  }
  if (!chosen) throw new PowerRequestError('POWER_PLANT_TOO_LARGE', `${powerMW} MW needs more than ${maxBlocks} blocks of accumulators`);

  const { shape, accumulators } = chosen;
  const grid = new TileGrid(catalog);
  for (const { x, y } of shape.attractors) grid.place({ prototypeId: attractor.entityId, tx: slot * x, ty: slot * y, dir: 'N' });
  for (const { x, y } of shape.free.slice(0, accumulators)) grid.place({ prototypeId: accumulator.id, tx: slot * x, ty: slot * y, dir: 'N' });
  const poles: PlacedEntity[][] = [];
  const middle = (pitch - 1) / 2;
  const connections: Array<[number, number]> = [];
  for (let y = middle; y < shape.height; y += pitch) {
    const row: PlacedEntity[] = [];
    for (let x = middle; x < shape.width; x += pitch) {
      const entity = grid.place({ prototypeId: pole.id, tx: slot * x, ty: slot * y, dir: 'N' });
      const west = row.at(-1);
      const north = poles.at(-1)?.[row.length];
      if (west) connections.push([west.id, entity.id]);
      if (north) connections.push([north.id, entity.id]);
      row.push(entity);
    }
    poles.push(row);
  }

  const id = 'lightning-power';
  const { strikesPerDay } = balance(shape, accumulators);
  const caughtMW = strikesPerDay * attractor.capturedMJ / daySeconds;
  const issues: ValidationIssue[] = [{
    code: 'POWER_LIGHTNING_CHANCE', severity: 'warning', blockId: id,
    message: `Strikes are random: the plant is sized to hold through ${playedRuns} runs of ${playedNights} played nights with ${Number(strikesPerDay.toFixed(1))} strikes each on average, starting with full accumulators`
  }, {
    code: 'POWER_LIGHTNING_RANGE', severity: 'warning', blockId: id,
    message: `Other attractors closer than ${2 * attractor.rangeTiles} tiles to those of the plant take part of its strikes`
  }];
  const { width, height } = grid.getBounds();
  const blueprint = withBlockPorts<WiredBlueprint>({
    id, label: `Lightning power ${Number(powerMW.toFixed(3))} MW on ${nameOfId(surface.id)}`, width, height, entities: [...grid.getEntities()], inputs: [], outputs: [],
    powerConnections: connections,
    description: plainWords([
      ...flowLines({ get: `${Number(powerMW.toFixed(3))} MW` }),
      `${shape.attractors.length} × ${attractor.entityId}, ${accumulators} × ${accumulator.id} (${Number((accumulators * storage.capacityMJ).toFixed(1))} MJ), ${poles.flat().length} × ${pole.id}.`,
      `${Number(powerMW.toFixed(3))} MW day and night of ${Number(caughtMW.toFixed(1))} MW caught on average; the rest is lost to the drain of the attractors and full accumulators.`,
      ...issues.map(({ message }) => `${message}.`)
    ].join('\n'), catalog)
  }, catalog);
  requirePlaceable(surface, blueprint.entities, catalog);
  return {
    blueprint, surfaceId: surface.id, attractorId: attractor.entityId, accumulatorId: accumulator.id, poleId: pole.id,
    attractorCount: shape.attractors.length, accumulatorCount: accumulators, plannedMW: powerMW, strikesPerDay, caughtMW,
    storageMJ: accumulators * storage.capacityMJ, dayCycle, issues
  };
}

/** Capacity and the slower of charge and discharge of one accumulator. */
function storageOf(accumulator: ReturnType<typeof selectAccumulator>): { capacityMJ: number; flowMW: number } {
  const { bufferMJ, inputFlowKW, outputFlowKW } = accumulator.powerSource;
  return { capacityMJ: bufferMJ, flowMW: Math.min(inputFlowKW, outputFlowKW) / 1000 };
}

/** The pole of a slot with the widest square block that it powers and whose wires reach the next one. */
function selectFieldPole(catalog: IGameDataCatalog, poleId: string | undefined): { pole: EntityPrototype; pitch: number } {
  const candidates = (poleId === undefined ? catalog.listEntities?.() ?? [] : [catalog.getEntity(poleId)]).flatMap((pole) => {
    const { width, height } = getEntityFootprint(pole, 'N');
    if (pole.category !== 'power-pole' || width !== slot || height !== slot) return [];
    const slots = Math.floor(Math.min(2 * (pole.powerSupplyRadius ?? 0), pole.wireReach ?? 0) / slot);
    const pitch = slots % 2 ? slots : slots - 1;
    return pitch >= 3 ? [{ pole, pitch }] : [];
  }).sort((a, b) => b.pitch - a.pitch || (a.pole.id < b.pole.id ? -1 : 1));
  if (!candidates[0]) throw new PowerRequestError('POWER_POLE_UNSUITABLE', `${poleId ?? 'No pole of the catalog'} is not ${slot}×${slot} with a supply area for a field of accumulators`);
  return candidates[0];
}

export interface LightningValidationOptions {
  data: LightningPlantData;
  plannedMW: number;
}

/**
 * What the general rules cannot see: to them attractors and accumulators are boxes. From the placed entities this rule
 * checks that every building stands in range of an attractor, that every attractor and accumulator is on a pole, and that
 * the nights played with these positions and counts hold the planned power.
 */
export class LightningPlantRule implements IValidationRule {
  readonly code = 'POWER_PLANT';

  constructor(private readonly options: LightningValidationOptions) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const { data, plannedMW } = this.options;
    const issues: ValidationIssue[] = [];
    const report = (code: string, message: string, entity?: PlacedEntity) => issues.push({
      code, message, severity: 'error', blockId: bp.id, ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
    });
    const poles = bp.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'power-pole');
    const powered = (entity: PlacedEntity) => poles.some((pole) =>
      poleCoversEntity(catalog.getEntity(pole.prototypeId), pole, catalog.getEntity(entity.prototypeId), entity));
    const attractors = bp.entities.flatMap((entity) => {
      const profile = data.attractors.find(({ entityId }) => entityId === entity.prototypeId);
      if (!profile) return [];
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      if (!powered(entity)) report('POWER_GENERATOR_UNPOWERED', `Attractor #${entity.id} is outside every pole's supply area`, entity);
      return [{ profile, x: entity.tx + width / 2, y: entity.ty + height / 2 }];
    });
    const accumulators: PlacedEntity[] = [];
    for (const entity of bp.entities) {
      const prototype = catalog.getEntity(entity.prototypeId);
      const { width, height } = getEntityFootprint(prototype, entity.dir);
      const safe = attractors.some(({ profile, x, y }) => {
        const dx = Math.max(Math.abs(entity.tx - x), Math.abs(entity.tx + width - x));
        const dy = Math.max(Math.abs(entity.ty - y), Math.abs(entity.ty + height - y));
        return dx * dx + dy * dy <= profile.rangeTiles * profile.rangeTiles;
      });
      if (!safe) report('POWER_LIGHTNING_EXPOSED', `Entity #${entity.id} is out of range of every attractor`, entity);
      if (!isAccumulatorProfile(prototype.powerSource)) continue;
      if (powered(entity)) accumulators.push(entity);
      else report('POWER_GENERATOR_UNPOWERED', `Accumulator #${entity.id} is outside every pole's supply area`, entity);
    }
    const [first] = attractors;
    const [store] = accumulators;
    if (!first || !store) {
      report('POWER_OUTPUT_SHORTFALL', 'The blueprint has no attractor or no accumulator');
      return issues;
    }
    const dayCycle = surfaceDayCycle(powerSurface(catalog, data.surfaceId)!);
    const least = playNights({
      attractor: first.profile, attractors: attractors.length, accumulators: accumulators.length, powerMW: plannedMW,
      strikesPerDay: strikesOn(catchmentTiles(attractors, first.profile.rangeTiles), data, dayCycle)
    }, data, dayCycle, storageOf(selectAccumulator(catalog, store.prototypeId)));
    if (least === undefined) report('POWER_OUTPUT_SHORTFALL', `The plant promises ${plannedMW.toFixed(3)} MW, and the accumulators run empty in the played nights`);
    return issues;
  }
}

export function createLightningValidation(options: LightningValidationOptions): ValidationPipeline {
  const general = createStampValidation();
  return new ValidationPipeline([{ code: 'STAMP', validate: (bp, catalog) => general.run(bp, catalog) }, new LightningPlantRule(options)]);
}
