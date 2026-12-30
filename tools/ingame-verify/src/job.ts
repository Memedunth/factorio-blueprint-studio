import type { BlockPort, ExportArtifact, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';

/** Force research that affects inserter throughput. */
export interface ResearchState {
  inserterStackSizeBonus: number;
  bulkInserterCapacityBonus: number;
}

/**
 * `engine-model` repeats the engine catalog's assumptions: ordinary inserters take 1 item,
 * bulk take 4 (bulk-inserter technology plus two levels of inserter-capacity-bonus).
 * `max` matches fully researched inserter-capacity-bonus-1..7 of the base game.
 */
export const RESEARCH_PRESETS = {
  'bonus-0': { inserterStackSizeBonus: 0, bulkInserterCapacityBonus: 1 },
  'bonus-1': { inserterStackSizeBonus: 0, bulkInserterCapacityBonus: 2 },
  'engine-model': { inserterStackSizeBonus: 0, bulkInserterCapacityBonus: 3 },
  max: { inserterStackSizeBonus: 2, bulkInserterCapacityBonus: 11 }
} as const satisfies Record<string, ResearchState>;

export type ResearchPreset = keyof typeof RESEARCH_PRESETS;

export interface JobPort {
  id: string;
  tx: number;
  ty: number;
  side: BlockPort['side'];
  direction: BlockPort['direction'];
  resource: string;
  kind: BlockPort['kind'];
  ratePerSecond: number;
  /** Belt or pipe prototype on the port tile: the scenario checks the built one against it. */
  entity: string;
  /** Planned supply mode: the input gets exactly `ratePerSecond`, split over both lanes. No field by default. */
  plannedSupply: boolean | undefined;
  /** The port is linked to a port of another blueprint (`links`, `fluidLinks`): it has no source or sink. */
  linked: boolean | undefined;
  /**
   * The port is a logistic chest of the blueprint itself: the stand fills a passive provider at an input and empties a
   * requester at an output without a loader, and `entity` is the chest prototype. No field by default.
   */
  chest: boolean | undefined;
}

/** A port of one of the job's blueprints: 1-based blueprint number and port id. */
export interface JobPortRef {
  blueprint: number;
  port: string;
}

/** A belt from an output port of one blueprint into an input port of another. */
export interface JobLink {
  from: JobPortRef;
  to: JobPortRef;
}

/** Fluid ports that become one pipe segment. */
export interface JobFluidLink {
  resource: string;
  ports: JobPortRef[];
}

export interface JobTarget {
  resource: string;
  /**
   * Internal final target without a physical output port: labs, rocket silo or station electricity
   * (`ratePerSecond` — MW, i.e. MJ/s, taken by the stand's load).
   */
  kind: 'research' | 'rocket-part' | 'power';
  ratePerSecond: number;
}

/** Resource of the `power` target: not a game item but the energy the stand's load receives. */
export const POWER_TARGET = 'electricity';

/** A full Nauvis day in Factorio 2.1.25: 7 min = 420 s = 25 200 ticks (= 14 × 1 800). */
export const SOLAR_DAY_TICKS = 25_200;
/** Burn cycle of one nuclear fuel cell (8 GJ / 40 MW = 200 s = 12 000 ticks). */
export const NUCLEAR_FUEL_CYCLE_TICKS = 12_000;
/** Minimum warm-up of a nuclear station: at least 2 fuel cycles (24 000 ticks, a multiple of the window). */
export const NUCLEAR_MIN_WARMUP_TICKS = 24_000;
/** Nuclear station measurement: exactly 3 fuel cycles (600 s = 36 000 ticks = 20 × 1 800). */
export const NUCLEAR_MEASURE_TICKS = 36_000;
/** Initial temperature of the nuclear plant's heat network (°C): boiling threshold with no spare heat above 500 °C. */
export const NUCLEAR_DEFAULT_PREHEAT_TEMP = 500;
/** One fuel cell to start a reactor (not 5, so a broken supply belt is not masked). */
export const NUCLEAR_DEFAULT_BOOTSTRAP_FUEL = 1;
/**
 * Minimum warm-up of a blueprint with fluids in `perPort` mode: 3 600 s. With planned supply oil factories reach steady
 * state slowly, and at 600 s the detector fired too early (`production` −5.5 % at 1 290 s).
 */
export const FLUID_MIN_WARMUP_TICKS = 216_000;
/**
 * Smallest plan of one output port over a measurement in `perPort` mode, units. In steady state a port's output per
 * window swings by a constant number of items (up to ±19), not by a share of the flow: `chemical` at 0.25/s over 600 s is
 * ±9.3 %, over 7 200 s ±0.8 %. On short measurements the 2.5 % tolerance judged the phase, not the copy; 45 units from 1 800.
 */
export const PORT_MIN_ITEMS = 1_800;
/** Limit of measurement extension: 7 200 s, i.e. a full plan for a port from 0.25 units/s. */
export const PORT_MAX_MEASURE_TICKS = 432_000;
/**
 * Smallest plan of the slowest output port or target over one settle segment in `perPort` mode, units. With a smaller
 * plan the segment is twice as long (20 min instead of 10) with the same tolerances. Packs come out in batches of 3, so
 * each segment edge can shift one batch: 6 units in total, which is 2.5 % (`PORT_SETTLE_TOLERANCE`) of 240.
 */
export const PORT_SETTLE_MIN_ITEMS = 240;

/**
 * Power station conditions: the stand lays water behind every offshore pump, fuels boilers or reactors once (by hand
 * like a player, because fuel inserters are powered by the station itself) and instead of a power source puts a load of
 * `plannedMW` in `secondary_input` mode. For solar (`dayNight`) the real Nauvis day is on (25 200 ticks); for nuclear
 * (`preheatTemp`, `spentFuelItemId`) the heat network is preheated to 500 °C without surplus enthalpy.
 */
export interface JobPower {
  plannedMW: number;
  /** Fuel with which the stand fuels boilers or reactors once (absent for a solar station). */
  fuel?: string;
  /** Solar station: Nauvis day/night cycle (25 200 ticks), check of brownouts and accumulator balance. */
  dayNight?: boolean;
  /** Nuclear station: initial temperature of reactors, heat pipes and heat exchangers, °C. */
  preheatTemp?: number;
  /** Fuel per boiler or reactor at the start (default 5 for a boiler, 1 for a reactor). */
  bootstrapFuel?: number;
  /** Id of spent nuclear fuel on the output port (discrete transit tolerance ±reactorCount). */
  spentFuelItemId?: string;
}

/** Chest on the edge of a robot factory through which an item enters or leaves (`RobotFactoryChest` of the engine). */
export interface JobRobotChest {
  tx: number;
  ty: number;
  itemId: string;
  ratePerSecond: number;
}

/**
 * Robot factory: the blueprint carries no robots, so the stand puts `count` robots `robot` into roboports, gives the
 * force the robot research bonuses and measures inputs and outputs by logistic chests on the blueprint edges.
 */
export interface JobRobots {
  robot: string;
  count: number;
  /** The force's `worker_robots_speed_modifier`: sum of the effects of researched technologies. */
  speedBonus: number;
  /** The force's `worker_robots_storage_bonus`. */
  storageBonus: number;
  intake: readonly JobRobotChest[];
  outtake: readonly JobRobotChest[];
}

/** The resource the scenario puts under every drill of the blueprint. */
export interface JobResource {
  name: string;
  /** Amount of one ore tile or deposit; for an infinite resource it sets its yield. */
  amount: number;
}

/** Mining conditions of the scenario: what lies under the drills and the drills' productivity bonus. */
export interface JobMining {
  resource: JobResource;
  productivityBonus?: number;
}

export interface JobBlueprint {
  id: string;
  label: string;
  /** 1-based position in the book. Not used for a single blueprint. */
  bookIndex: number;
  entityCount: number;
  minTx: number;
  minTy: number;
  width: number;
  height: number;
  ports: JobPort[];
  /** Internal final targets of the blueprint (`research`, `rocket-part`) that have no output ports. */
  targets: JobTarget[];
  /** Planned production graph of the block. Not passed to the game, only needed by the report. */
  production: readonly ProductionNode[];
  /** Only for mining blueprints. */
  resource: JobResource | undefined;
  /** Only for power stations. */
  power: JobPower | undefined;
  /** Robot factory only: how many robots of which prototype the stand puts into roboports. */
  robots: { robot: string; count: number } | undefined;
}

/**
 * Settle tolerance of one output port in `perPort` mode: that of the verdict itself, 2.5 %. The sum of ports stays
 * within `settleTolerance` (1 %). Copies in a stack are out of phase and noisy independently, so 1 % on every port at
 * once almost never happens.
 */
export const PORT_SETTLE_TOLERANCE = 0.025;

export interface VerifyTiming {
  /** Minimum warm-up. Then the scenario waits until port flows are steady. */
  warmupTicks: number;
  /** Warm-up limit: after it the measurement starts even if the state is not steady. */
  maxWarmupTicks: number;
  measureTicks: number;
  sampleTicks: number;
  windowTicks: number;
  /** Windows in each of the two segments the steady-state check compares; `buildJob` doubles them for slow ports. */
  settleWindows: number;
  /** Allowed relative difference of flows between these segments. */
  settleTolerance: number;
}

export interface VerifyJob extends VerifyTiming {
  exportString: string;
  outputFile: string;
  /** Write every entity's state at the end of measurement and time series by window (`--probe`). */
  probe: boolean;
  /** Prefix of probe files in `script-output`: the blueprint number and `.json` are appended. */
  probeFile: string;
  research: ResearchState;
  miningProductivityBonus: number;
  /** Force robot research bonuses. Absent without a robot factory. */
  robotSpeedBonus: number | undefined;
  robotStorageBonus: number | undefined;
  /** Output blocking after the first measurement: for how many ticks outputs accept nothing. No field by default. */
  blockTicks: number | undefined;
  /** How many ticks after reopening outputs are given to return to the plan. Set together with `blockTicks`. */
  recoverTicks: number | undefined;
  /** Linked blueprints (`link.ts`). No fields by default. */
  links: JobLink[] | undefined;
  fluidLinks: JobFluidLink[] | undefined;
  /** Every output port settles and is judged separately (`VerifyModes.perPort`). No field by default. */
  perPort: boolean | undefined;
  /** Settle tolerance of each output port in `perPort` mode. No field by default; without it `settleTolerance` applies. */
  portSettleTolerance: number | undefined;
  blueprints: JobBlueprint[];
}

export class JobBuildError extends Error {}

/** A port by blueprint id and port: how a link is described before blueprints get numbers in the job. */
export interface PortAddress {
  block: string;
  port: string;
}

export interface FactoryLinks {
  belts: ReadonlyArray<{ from: PortAddress; to: PortAddress }>;
  fluids: ReadonlyArray<{ resource: string; ports: readonly PortAddress[]; free?: PortAddress }>;
}

/** Stand modes. An empty object is a default launch: job and verdict are the same as without modes. */
export interface VerifyModes {
  plannedSupply?: boolean;
  block?: { blockTicks: number; recoverTicks: number };
  links?: FactoryLinks;
  /**
   * Verdict per output port, not only per resource total: a port must settle before measurement and deliver its own plan
   * (`portVerdict`); a run that hits the warm-up limit unsettled fails. A blueprint with fluids warms up at least
   * `FLUID_MIN_WARMUP_TICKS`, and measurement lasts until the slowest port's plan reaches `PORT_MIN_ITEMS`.
   * When that port plans less than `PORT_SETTLE_MIN_ITEMS` per settle segment, the segment is doubled (once).
   */
  perPort?: boolean;
}

/** Whether a blueprint has fluids: by the recipe flows of its plan and by ports, not by item names. */
function processesFluids(spatial: SpatialBlueprintIR, production: readonly ProductionNode[]): boolean {
  return !!spatial.ports?.some(({ kind }) => kind === 'fluid')
    || production.some(({ inputs, outputs }) => [...inputs, ...outputs].some(({ isFluid }) => isFluid));
}

function describePort(spatial: SpatialBlueprintIR, port: BlockPort, plannedSupply: boolean, linked: boolean): JobPort {
  const entity = spatial.entities.find(({ tx, ty }) => tx === port.tx && ty === port.ty);
  if (!entity) throw new JobBuildError(`Port ${port.id} of blueprint ${spatial.id} has no entity on tile (${port.tx}, ${port.ty})`);
  if (port.tx !== 0 && port.ty !== 0 && port.tx !== spatial.width - 1 && port.ty !== spatial.height - 1) {
    throw new JobBuildError(`Port ${port.id} of blueprint ${spatial.id} is not on the perimeter: the stand has nowhere to put a source`);
  }
  return {
    id: port.id, tx: port.tx, ty: port.ty, side: port.side, direction: port.direction,
    resource: port.resourceId, kind: port.kind, ratePerSecond: port.ratePerSecond, entity: entity.prototypeId,
    plannedSupply: (plannedSupply && !linked && port.direction === 'in') || undefined, linked: linked || undefined, chest: undefined
  };
}

/** Chests of a robot factory as ports: passive providers on the west edge, requesters on the east. */
function robotPorts(spatial: SpatialBlueprintIR, robots: JobRobots): JobPort[] {
  const port = (chest: JobRobotChest, index: number, direction: 'in' | 'out'): JobPort => {
    const entity = spatial.entities.find(({ tx, ty }) => tx === chest.tx && ty === chest.ty);
    if (!entity) throw new JobBuildError(`Chest ${chest.itemId} of blueprint ${spatial.id} does not stand on tile (${chest.tx}, ${chest.ty})`);
    return {
      id: `${direction}-${index + 1}-${chest.itemId}`, tx: chest.tx, ty: chest.ty, side: direction === 'in' ? 'W' : 'E', direction,
      resource: chest.itemId, kind: 'item', ratePerSecond: chest.ratePerSecond, entity: entity.prototypeId,
      plannedSupply: undefined, linked: undefined, chest: true
    };
  };
  return [...robots.intake.map((chest, index) => port(chest, index, 'in')), ...robots.outtake.map((chest, index) => port(chest, index, 'out'))];
}

function describeTargets(spatial: SpatialBlueprintIR, production: readonly ProductionNode[]): JobTarget[] {
  const exportedOutputs = new Set(
    (spatial.ports ?? []).filter(({ direction }) => direction === 'out').map(({ resourceId }) => resourceId)
  );
  const hasLab = spatial.entities.some(({ prototypeId }) => prototypeId === 'lab');
  const hasSilo = spatial.entities.some(({ prototypeId }) => prototypeId === 'rocket-silo');
  const candidates: Array<{ resource: string; kind: JobTarget['kind']; enabled: boolean }> = [
    { resource: 'research', kind: 'research', enabled: hasLab },
    { resource: 'rocket-part', kind: 'rocket-part', enabled: hasSilo }
  ];
  const targets: JobTarget[] = [];
  for (const { resource, kind, enabled } of candidates) {
    if (!enabled || exportedOutputs.has(resource)) continue;
    const rate = production.reduce(
      (sum, node) => sum + node.outputs.filter(({ itemId }) => itemId === resource).reduce((s, out) => s + out.ratePerSec, 0),
      0
    );
    if (rate > 0) targets.push({ resource, kind, ratePerSecond: rate });
  }
  return targets;
}

/** Research in a game is shared by all blueprints, so in a linked factory its plan is the sum, measured by the first one. */
function shareResearch(blueprints: readonly JobBlueprint[]): void {
  const labs = blueprints.flatMap(({ targets }) => targets.filter(({ kind }) => kind === 'research'));
  const [first] = labs;
  if (!first) return;
  first.ratePerSecond = labs.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0);
  for (const blueprint of blueprints) blueprint.targets = blueprint.targets.filter((target) => target.kind !== 'research' || target === first);
}

export function buildJob(
  artifact: ExportArtifact,
  /** Planned graph for a blueprint that did not keep its own (single factory, main bus). */
  fallbackProduction: readonly ProductionNode[],
  timing: VerifyTiming,
  research: ResearchState,
  outputFile: string,
  probe = false,
  mining?: JobMining,
  modes: VerifyModes = {},
  power?: JobPower,
  robots?: JobRobots
): VerifyJob {
  const isNuclear = !!power && (power.preheatTemp !== undefined || power.spentFuelItemId !== undefined);
  const effectivePower: JobPower | undefined = isNuclear
    ? {
      ...power,
      preheatTemp: power.preheatTemp ?? NUCLEAR_DEFAULT_PREHEAT_TEMP,
      bootstrapFuel: power.bootstrapFuel ?? NUCLEAR_DEFAULT_BOOTSTRAP_FUEL
    }
    : power;

  let effectiveTiming: VerifyTiming = timing;
  if (effectivePower?.dayNight) {
    // A solar station is measured on whole Nauvis days (25 200 ticks) with a fixed warm-up (settling is off).
    const dayWarmup = timing.warmupTicks > 0 && timing.warmupTicks % SOLAR_DAY_TICKS === 0 ? timing.warmupTicks : SOLAR_DAY_TICKS;
    const dayMeasure = timing.measureTicks > 0 && timing.measureTicks % SOLAR_DAY_TICKS === 0 ? timing.measureTicks : SOLAR_DAY_TICKS;
    effectiveTiming = { ...timing, warmupTicks: dayWarmup, maxWarmupTicks: dayWarmup, measureTicks: dayMeasure };
  } else if (isNuclear && Number.isInteger(timing.windowTicks) && timing.windowTicks > 0) {
    const minWarmup = Math.ceil(NUCLEAR_MIN_WARMUP_TICKS / timing.windowTicks) * timing.windowTicks;
    const nuclearWarmup = Math.max(timing.warmupTicks, minWarmup);
    const nuclearMaxWarmup = Math.max(timing.maxWarmupTicks, nuclearWarmup);
    const nuclearMeasure = timing.measureTicks >= NUCLEAR_MEASURE_TICKS
      && timing.measureTicks % NUCLEAR_FUEL_CYCLE_TICKS === 0
      && timing.measureTicks % timing.windowTicks === 0
      ? timing.measureTicks
      : Math.ceil(NUCLEAR_MEASURE_TICKS / timing.windowTicks) * timing.windowTicks;
    effectiveTiming = { ...timing, warmupTicks: nuclearWarmup, maxWarmupTicks: nuclearMaxWarmup, measureTicks: nuclearMeasure };
  }

  const productionOf = (spatial: SpatialBlueprintIR) => spatial.production?.length ? spatial.production : artifact.blocks.length === 1 ? fallbackProduction : [];
  if (modes.perPort) {
    if (modes.links) throw new JobBuildError('Per-port verdict cannot be combined with linked modules: their ports have no counters');
    if (artifact.blocks.some(({ spatial }) => processesFluids(spatial, productionOf(spatial)))) {
      const { windowTicks: window } = effectiveTiming;
      const warmup = Math.max(effectiveTiming.warmupTicks, Math.ceil(FLUID_MIN_WARMUP_TICKS / window) * window);
      effectiveTiming = { ...effectiveTiming, warmupTicks: warmup, maxWarmupTicks: Math.max(effectiveTiming.maxWarmupTicks, warmup) };
    }
    const rates = [
      ...artifact.blocks.flatMap(({ spatial }) => spatial.ports ?? []).filter(({ direction, ratePerSecond }) => direction === 'out' && ratePerSecond > 0).map(({ ratePerSecond }) => ratePerSecond),
      ...artifact.blocks.flatMap(({ spatial }) => describeTargets(spatial, productionOf(spatial))).filter(({ kind, ratePerSecond }) => kind !== 'power' && ratePerSecond > 0).map(({ ratePerSecond }) => ratePerSecond)
    ];
    // Stations are measured on whole days and fuel cycles: leave their measurement alone.
    if (rates.length && !effectivePower) {
      const { windowTicks: window, measureTicks: base, settleWindows: segment } = effectiveTiming;
      const slowest = Math.min(...rates);
      const wanted = Math.min(PORT_MAX_MEASURE_TICKS, PORT_MIN_ITEMS / slowest * 60);
      const slow = slowest * segment * window / 60 < PORT_SETTLE_MIN_ITEMS - 1e-6;
      effectiveTiming = { ...effectiveTiming, measureTicks: Math.max(base, Math.ceil(wanted / window - 1e-6) * window), settleWindows: slow ? 2 * segment : segment };
    }
  }

  const { warmupTicks, maxWarmupTicks, measureTicks, sampleTicks, windowTicks, settleTolerance, ...rest } = effectiveTiming;
  for (const [name, value] of Object.entries({ warmupTicks, maxWarmupTicks, measureTicks, sampleTicks, windowTicks, ...rest })) {
    if (!Number.isInteger(value) || value <= 0) throw new JobBuildError(`${name} must be a positive integer, got ${value}`);
  }
  if (!(settleTolerance > 0 && settleTolerance < 1)) throw new JobBuildError(`settleTolerance must be a fraction between 0 and 1, got ${settleTolerance}`);
  if (maxWarmupTicks < warmupTicks) throw new JobBuildError('The warm-up limit is below the minimum warm-up');
  if (robots && (artifact.blocks.length !== 1 || modes.links)) throw new JobBuildError('The stand measures a robot factory as one blueprint without links');
  if (windowTicks % sampleTicks !== 0 || [warmupTicks, maxWarmupTicks, measureTicks].some((ticks) => ticks % windowTicks !== 0)) {
    throw new JobBuildError('Warm-up and measurement must be multiples of the window, and the window of the chest polling step');
  }
  for (const ticks of modes.block ? [modes.block.blockTicks, modes.block.recoverTicks] : []) {
    if (!Number.isInteger(ticks) || ticks < windowTicks || ticks % windowTicks !== 0) {
      throw new JobBuildError(`Blocking and recovery must be positive multiples of the window (${windowTicks} ticks), got ${ticks}`);
    }
  }
  const address = ({ block, port }: PortAddress) => `${block}|${port}`;
  const linked = new Set([
    ...(modes.links?.belts ?? []).flatMap(({ from, to }) => [from, to]),
    // A free port of a group keeps its source or sink: through it the group receives or gives fluid.
    ...(modes.links?.fluids ?? []).flatMap(({ ports, free }) => ports.filter((port) => !free || address(port) !== address(free)))
  ].map(address));
  const blockNumber = new Map(artifact.blocks.map(({ blockId }, index) => [blockId, index + 1]));
  const reference = ({ block, port }: PortAddress): JobPortRef => {
    const blueprint = blockNumber.get(block);
    if (!blueprint || !artifact.blocks[blueprint - 1]!.spatial.ports?.some(({ id }) => id === port)) {
      throw new JobBuildError(`A link refers to an unknown port ${block}/${port}`);
    }
    return { blueprint, port };
  };
  const blueprints = artifact.blocks.map(({ blockId, label, spatial }, index): JobBlueprint => {
    if (spatial.entities.length === 0) throw new JobBuildError(`Blueprint ${blockId} is empty`);
    if (!spatial.ports?.length && !effectivePower && !robots) throw new JobBuildError(`Blueprint ${blockId} has no physical ports`);
    const production = productionOf(spatial);
    return {
      id: blockId,
      label,
      bookIndex: index + 1,
      entityCount: spatial.entities.length,
      minTx: Math.min(...spatial.entities.map(({ tx }) => tx)),
      minTy: Math.min(...spatial.entities.map(({ ty }) => ty)),
      width: spatial.width,
      height: spatial.height,
      ports: robots
        ? robotPorts(spatial, robots)
        : (spatial.ports ?? []).map((port) => describePort(spatial, port, modes.plannedSupply ?? false, linked.has(address({ block: blockId, port: port.id })))),
      targets: effectivePower ? [{ resource: POWER_TARGET, kind: 'power', ratePerSecond: effectivePower.plannedMW }] : describeTargets(spatial, production),
      production,
      resource: mining?.resource,
      power: effectivePower,
      robots: robots && { robot: robots.robot, count: robots.count }
    };
  });
  if (modes.links) shareResearch(blueprints);
  return {
    ...effectiveTiming, exportString: artifact.blueprintString, outputFile, probe, probeFile: outputFile.replace(/\.json$/, '') + '-probe-',
    research: { ...research }, miningProductivityBonus: mining?.productivityBonus ?? 0,
    robotSpeedBonus: robots?.speedBonus, robotStorageBonus: robots?.storageBonus,
    blockTicks: modes.block?.blockTicks, recoverTicks: modes.block?.recoverTicks,
    links: modes.links?.belts.map(({ from, to }) => ({ from: reference(from), to: reference(to) })),
    fluidLinks: modes.links?.fluids.map(({ resource, ports }) => ({ resource, ports: ports.map(reference) })),
    perPort: modes.perPort || undefined,
    portSettleTolerance: modes.perPort ? Math.max(settleTolerance, PORT_SETTLE_TOLERANCE) : undefined,
    blueprints
  };
}

const LUA_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const utf8 = new TextEncoder();

/** A Lua string in double quotes. Everything outside printable ASCII is encoded as decimal UTF-8 bytes. */
export function luaString(value: string): string {
  let out = '"';
  for (const byte of utf8.encode(value)) {
    if (byte === 0x22 || byte === 0x5c) out += '\\' + String.fromCharCode(byte);
    else if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
    else out += '\\' + byte.toString().padStart(3, '0');
  }
  return out + '"';
}

/** Serializes a JSON-like value into a Lua literal. `undefined` and `null` become absent fields. */
export function toLua(value: unknown): string {
  if (typeof value === 'string') return luaString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new JobBuildError(`Number ${value} has no Lua literal`);
    return String(value);
  }
  if (Array.isArray(value)) return `{${value.map((item) => toLua(item ?? false)).join(',')}}`;
  if (value && typeof value === 'object') {
    const fields = Object.entries(value)
      .filter(([, field]) => field !== undefined && field !== null)
      .map(([key, field]) => `${LUA_IDENTIFIER.test(key) ? key : `[${luaString(key)}]`}=${toLua(field)}`);
    return `{${fields.join(',')}}`;
  }
  throw new JobBuildError(`A value of type ${typeof value} cannot be serialized to Lua`);
}

/** The job.lua module for a scenario. The planned graph stays on the Node side. */
export function jobToLuaModule(job: VerifyJob): string {
  const blueprints = job.blueprints.map(({ production: _production, ...blueprint }) => blueprint);
  return `-- Generated by tools/ingame-verify. Do not edit by hand.\nreturn ${toLua({ ...job, blueprints })}\n`;
}
