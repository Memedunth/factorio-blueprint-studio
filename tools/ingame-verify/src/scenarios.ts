import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { balancerSupportsTier, vanillaSciencePacks } from '@fbs/data';
import {
  BlueprintCodec, buildBeltRateLimiter, buildMiningField, buildNuclearPlant, buildRobotFactory, buildSolarPlant, buildSteamPlant, buildWellField, cellLibrary, CellRowStamp,
  createDefaultStampRegistry, createStampValidation, DagProductionSolver, defaultBlockFusionRules, defaultStampStrategies,
  LayoutAwareSegmenter, catalogWithPipedFluids, robotBonuses, StampRegistry
} from '@fbs/engine';
import type { CellDefinition, CellLibrary } from '@fbs/engine';
import type {
  BeltTier, BlockPort, BlueprintWire, ExportArtifact, IGameDataCatalog, ISegmentationPolicy, IStampStrategy,
  PlacedEntity, ProductionIntent, SpatialBlueprintIR
} from '@fbs/ir';
import type { MiningFieldRequest, NuclearPlantRequest, RobotFactory, RobotFactoryRequest, SolarPlantRequest, SteamPlantRequest } from '@fbs/engine';
import { standBalancerLayout, standBalancers } from './balancerDesigns.js';
import balancerSets from '../fixtures/balancer-sets.json';
import type { JobMining, JobPower } from './job.js';
import type { PipedRobots } from './robotPipes.js';
import { passingArms, passingConsumerBook, passingTable } from './passingConsumer.js';
import type { ScenarioReport } from './report.js';

export interface VerifyScenario {
  id: string;
  label: string;
  /** Included in a launch without `--scenario`. */
  default: boolean;
  /** Checks the stand itself: its failure means the measurements of other scenarios cannot be trusted. */
  calibration?: boolean;
  gameVersion: ProductionIntent['options']['gameVersion'];
  intent?: ProductionIntent;
  /** Optional segmentation policy (in particular to check alternative merged pairs on the stand). */
  segmenter?: ISegmentationPolicy;
  /** Optional stamp registry (cell synthesis probe: a cell stamp outside the default registry). */
  stamps?: () => StampRegistry;
  /** Keep only the chosen blocks (by `blockId`) of the `intent` result in a smaller book. */
  onlyBlocks?: readonly string[];
  /** A ready blueprint instead of running the engine. */
  artifact?: (catalog: IGameDataCatalog) => ExportArtifact;
  /** Mining blueprint: the resource the stand puts under drills and their productivity bonus. */
  mining?: JobMining;
  /** Feed exactly the planned rate to inputs regardless of `--supply`: the scenario itself sets the flow on the belt. */
  plannedSupply?: boolean;
  /** Measurement scenario: this table is printed instead of each blueprint's ports. */
  table?: (report: ScenarioReport, catalog: IGameDataCatalog) => string[];
  /** Power station: load for planned output and fuel for the first start. */
  power?: JobPower;
  /** Robot factory: target and items from outside; `buildRobotScenario` gives blueprint, fleet and port chests. */
  robots?: RobotScenario;
  /** Resource kind for `--resource`: what the blueprint mines or what the station makes power from. */
  resource?: string;
  /** Negative control: a broken blueprint must give a shortfall, otherwise the stand does not see defects. */
  expectShortfall?: boolean;
  warmupTicks?: number;
  maxWarmupTicks?: number;
  measureTicks?: number;
}

const unmoduled: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book'
};

/**
 * Scenarios of the cell synthesis probe: a request in book mode and the block to measure. The requests are the same as in
 * `tools/cell-synth/classes.json` (`cellClass`); `tests/invariants/cell-library.test.ts` checks that they match.
 */
export const cellProbes: ReadonlyArray<{
  id: string; cellClass: string; block: string; intent: ProductionIntent;
  /** Foundry artifact for this class: `tools/foundry/artifacts/<foundry>.json`. */
  foundry: string;
  /** Only this cell in the registry (to check a mechanism the best cell of the class did not choose). */
  only?: boolean;
}> = [
  {
    id: 'chem-pack-yellow', cellClass: 'chem-pack-yellow-am2', block: 'chemical-science-pack',
    foundry: 'chem-pack-yellow-am2',
    intent: { targets: [{ itemId: 'chemical-science-pack', ratePerSecond: 1 }], options: unmoduled }
  },
  {
    id: 'ac-red-b4', cellClass: 'ac-red-am3-b4', block: 'advanced-circuit',
    foundry: 'ac-red-am3-b4-rows2',
    intent: {
      targets: [{ itemId: 'advanced-circuit', ratePerSecond: 10 }],
      options: {
        gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
        modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 4
      }
    }
  },
  {
    id: 'plastic-yellow', cellClass: 'plastic-yellow-chem', block: 'plastic-bar',
    foundry: 'plastic-yellow-chem',
    intent: { targets: [{ itemId: 'plastic-bar', ratePerSecond: 30 }], options: unmoduled }
  }
];

const beaconedRed: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
  modulePreset: 'beaconed-t3'
};

/**
 * Three straight belts with ports at the ends. The engine is not involved: if the stand's sources, sinks and counters
 * work, every belt carries exactly its rated throughput.
 */
function calibrationBelts(catalog: IGameDataCatalog): ExportArtifact {
  const tiers: BeltTier[] = ['yellow', 'red', 'blue'];
  const length = 12;
  const entities: PlacedEntity[] = [];
  const ports: BlockPort[] = [];
  tiers.forEach((tier, row) => {
    const ty = row * 2;
    const prototypeId = catalog.getBeltEntityId(tier);
    const capacity = catalog.getBeltThroughput(tier);
    for (let tx = 0; tx < length; tx++) entities.push({ id: entities.length + 1, prototypeId, tx, ty, dir: 'E' });
    const port = { resourceId: 'iron-plate', kind: 'item', ratePerSecond: capacity, capacity, ty } as const;
    ports.push(
      { ...port, id: `${tier}-in`, side: 'W', tx: 0, direction: 'in' },
      { ...port, id: `${tier}-out`, side: 'E', tx: length - 1, direction: 'out' }
    );
  });
  const spatial: SpatialBlueprintIR = {
    id: 'calibration-belts', label: 'Calibration: straight belts', width: length, height: tiers.length * 2 - 1,
    entities, inputs: [], outputs: [], ports
  };
  const codec = new BlueprintCodec();
  return {
    mode: 'blueprint-book',
    blueprintString: codec.encodeBook(spatial.label, [spatial], catalog),
    blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString: codec.encode(spatial, catalog) }]
  };
}

/**
 * Priority of the straight lane over side-loading. The upper red belt is full from its input, and a side belt side-loads
 * its left lane: if the straight lane has priority, the side input gives nothing. The lower belt arrives through a
 * yellow section (7.5/s per lane) and is side-loaded from below onto the right lane: the side input fills only the gaps,
 * exactly 7.5/s, and the straight input gives all its 15/s.
 */
function sideloadPriorityBelts(catalog: IGameDataCatalog): ExportArtifact {
  const red = catalog.getBeltEntityId('red');
  const yellow = catalog.getBeltEntityId('yellow');
  const length = 12;
  const entities: PlacedEntity[] = [];
  const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
    entities.push({ id: entities.length + 1, prototypeId, tx, ty, dir });
  for (let tx = 0; tx < length; tx++) put(red, tx, 2, 'E');
  put(red, 5, 0, 'S');
  put(red, 5, 1, 'S');
  for (let tx = 0; tx < length; tx++) put(tx < 4 ? yellow : red, tx, 4, 'E');
  put(red, 7, 6, 'N');
  put(red, 7, 5, 'N');
  const port = (id: string, side: BlockPort['side'], tx: number, ty: number, direction: BlockPort['direction'], capacity: number): BlockPort =>
    ({ id, side, tx, ty, direction, resourceId: 'iron-plate', kind: 'item', ratePerSecond: capacity, capacity });
  const ports: BlockPort[] = [
    port('straight-full-in', 'W', 0, 2, 'in', 30), port('side-full-in', 'N', 5, 0, 'in', 30), port('full-out', 'E', length - 1, 2, 'out', 30),
    port('straight-yellow-in', 'W', 0, 4, 'in', 15), port('side-gaps-in', 'S', 7, 6, 'in', 30), port('gaps-out', 'E', length - 1, 4, 'out', 22.5)
  ];
  const spatial: SpatialBlueprintIR = {
    id: 'sideload-priority', label: 'Priority of the straight lane over side-loading', width: length, height: 7,
    entities, inputs: [], outputs: [], ports
  };
  const codec = new BlueprintCodec();
  return {
    mode: 'blueprint-book',
    blueprintString: codec.encodeBook(spatial.label, [spatial], catalog),
    blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString: codec.encode(spatial, catalog) }]
  };
}

/**
 * Flow limiter on a belt: a pulse token bucket from two combinators
 * (`arithmetic-combinator` + `decider-combinator`, checked against `tests/fixtures/belt-rate-limiter.txt`).
 * Checks three modes: 1.000/s on a full red belt (2 lanes), 1.000/s on one lane (side-loading)
 * and 7.143/s (rocket silo input rate) on a full red belt.
 */
function beltRateLimiterBelts(catalog: IGameDataCatalog): ExportArtifact {
  const red = catalog.getBeltEntityId('red');
  const length = 12;
  const entities: PlacedEntity[] = [];
  const wires: BlueprintWire[] = [];
  const put = (entity: Omit<PlacedEntity, 'id'>) => {
    const placed: PlacedEntity = { id: entities.length + 1, ...entity };
    entities.push(placed);
    return placed;
  };
  const ports: BlockPort[] = [];
  const addLimitedLine = (id: string, beltY: number, ratePerSec: number, singleLane: boolean) => {
    if (singleLane) {
      // Dummy straight belt at (1, beltY) forces a genuine T-junction side-load onto 1 lane only.
      put({ prototypeId: red, tx: 1, ty: beltY, dir: 'E' });
      put({ prototypeId: red, tx: 2, ty: beltY - 1, dir: 'S' });
      put({ prototypeId: red, tx: 2, ty: beltY - 2, dir: 'S' });
      ports.push({ id: `${id}-in`, side: 'N', tx: 2, ty: 0, direction: 'in', resourceId: 'iron-plate', kind: 'item', ratePerSecond: ratePerSec, capacity: 30 });
      for (let ty = 0; ty < beltY - 2; ty++) put({ prototypeId: red, tx: 2, ty, dir: 'S' });
    } else {
      for (let tx = 0; tx < 2; tx++) put({ prototypeId: red, tx, ty: beltY, dir: 'E' });
      ports.push({ id: `${id}-in`, side: 'W', tx: 0, ty: beltY, direction: 'in', resourceId: 'iron-plate', kind: 'item', ratePerSecond: ratePerSec, capacity: 30 });
    }
    const spec = buildBeltRateLimiter(
      ratePerSec,
      { tx: 4, ty: beltY + 1, dir: 'E' },
      { tx: 6, ty: beltY + 1, dir: 'E' }
    );
    for (let tx = 2; tx < length; tx++) {
      const belt = put({ prototypeId: red, tx, ty: beltY, dir: 'E', ...(tx === 6 && { controlBehavior: spec.beltControlBehavior }) });
      if (tx === 6) {
        const arith = put(spec.arithmetic);
        const dec = put(spec.decider);
        wires.push(...spec.wires(belt.id, arith.id, dec.id));
      }
    }
    ports.push({ id: `${id}-out`, side: 'E', tx: length - 1, ty: beltY, direction: 'out', resourceId: 'iron-plate', kind: 'item', ratePerSecond: ratePerSec, capacity: 30 });
  };
  // Line 1 (y=2): 1/s on 1 lane (side-loaded from north at x=2)
  addLimitedLine('lane1-1ps', 2, 1.0, true);
  // Line 2 (y=5): 1/s on full 2-lane red belt
  addLimitedLine('full-1ps', 5, 1.0, false);
  // Line 3 (y=8): 7.143/s (rocket-silo input rate) on full 2-lane red belt
  addLimitedLine('full-7_143ps', 8, 1 / 0.14, false);
  // One substation powers all 6 combinators cleanly.
  put({ prototypeId: 'substation', tx: 5, ty: 10, dir: 'N' });
  const spatial: SpatialBlueprintIR = {
    id: 'belt-rate-limiter', label: 'Flow limiter on a belt', width: length, height: 12,
    entities, wires, inputs: [], outputs: [], ports
  };
  const codec = new BlueprintCodec();
  return {
    mode: 'blueprint-book',
    blueprintString: codec.encodeBook(spatial.label, [spatial], catalog),
    blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString: codec.encode(spatial, catalog) }]
  };
}

/** Robot factory: what it makes, from what, on which machines and with which research. */
export interface RobotScenario {
  targets: Array<{ itemId: string; ratePerSecond: number }>;
  /** Items the factory receives into west edge chests: the solver does not see their recipes. */
  rawItems: readonly string[];
  options?: Partial<ProductionIntent['options']>;
  request?: RobotFactoryRequest;
}

/** A catalog in which nothing makes the `rawItems`: the solver takes them from outside, the rest is as in `catalog`. */
export function withRawItems(catalog: IGameDataCatalog, rawItems: readonly string[]): IGameDataCatalog {
  const raw = new Set(rawItems);
  const view = Object.create(catalog) as IGameDataCatalog & { getRecipesProducing: IGameDataCatalog['getRecipesProducing'] };
  view.getRecipesProducing = (itemId) => (raw.has(itemId) ? [] : catalog.getRecipesProducing(itemId));
  return view;
}

/** Solver plan, robot factory and stand conditions for it: robots into roboports, research bonuses, port chests. */
export async function buildRobotScenario(
  scenario: RobotScenario, catalog: IGameDataCatalog
): Promise<{ factory: RobotFactory; artifact: ExportArtifact; robots: PipedRobots }> {
  const intent: ProductionIntent = { targets: scenario.targets, options: { ...unmoduled, ...scenario.options } };
  const graph = await new DagProductionSolver().solve(intent, withRawItems(catalogWithPipedFluids(catalog, intent), scenario.rawItems));
  const factory = buildRobotFactory(graph, scenario.request ?? {}, catalog);
  const bonuses = robotBonuses(catalog, scenario.request?.researchedTechnologies);
  return {
    factory,
    artifact: singleBlueprint(factory.blueprint, catalog),
    robots: {
      robot: factory.robotId, count: factory.robotCount, speedBonus: bonuses.speed, storageBonus: bonuses.payload,
      intake: factory.intake, outtake: factory.outtake.map(({ tx, ty, itemId, ratePerSecond }) => ({ tx, ty, itemId, ratePerSecond })), pipes: factory.pipes
    }
  };
}

/**
 * Negative control of a site or station: the same blueprint and plan without a tenth of drills, pumpjacks, generators
 * or panels. The other entities stay, so only the output measurement can fail the scenario.
 */
function withoutProducers(spatial: SpatialBlueprintIR, catalog: IGameDataCatalog): SpatialBlueprintIR {
  const producers = spatial.entities.filter(({ prototypeId }) => {
    const { mining, powerSource, category } = catalog.getEntity(prototypeId);
    return !!mining || powerSource?.kind === 'fluid-generator' || category === 'solar-panel';
  });
  if (!producers.length) throw new Error(`${spatial.id}: nothing to remove for the negative control`);
  const removed = new Set(producers.slice(-Math.ceil(producers.length / 10)));
  return { ...spatial, entities: spatial.entities.filter((entity) => !removed.has(entity)) };
}

/** Scenario of one ready blueprint and, if needed, its negative control. */
function resourceScenario(
  scenario: Omit<VerifyScenario, 'artifact' | 'default' | 'gameVersion'>, build: (catalog: IGameDataCatalog) => SpatialBlueprintIR, control: boolean
): VerifyScenario[] {
  const common = { ...scenario, default: false, gameVersion: 'vanilla-2.0' as const };
  return [
    { ...common, artifact: (catalog) => singleBlueprint(build(catalog), catalog) },
    ...(control ? [{
      ...common, id: `${scenario.id}-control`, label: `${scenario.label}: control without 10 % of producers, a shortfall is expected`, expectShortfall: true,
      artifact: (catalog: IGameDataCatalog) => singleBlueprint(withoutProducers(build(catalog), catalog), catalog)
    }] : [])
  ];
}

/** One blueprint without a book: `stack.import_stack` accepts it the same way. */
function singleBlueprint(spatial: SpatialBlueprintIR, catalog: IGameDataCatalog): ExportArtifact {
  const blueprintString = new BlueprintCodec().encode(spatial, catalog);
  return { mode: 'compact-factory', blueprintString, blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString }] };
}

/**
 * Balancers on every belt colour that their underground belts allow. `full` — all inputs full: outputs must get equal shares
 * and together the smaller of the two sides. `single` — only the first input full: each output must get 1/M of a belt.
 * `part` — half of the inputs full and half of the outputs open, in three ways. A design without full throughput may pass
 * less, so its plan is the worst case it states; whether the outputs are equal shows in the port table. `sets` — of the
 * designs that promise everything, the three sets of belts each that lost most in the model of single items
 * (`BalancerItems` in `tests/support/balancerModel.ts`).
 */
/** What the stand sends through a balancer: everything, the first belt alone, or about half of the belts in and out. */
const balancerLoads = {
  full: 'all inputs full', single: 'only the first input full', part: 'half of the inputs full and half of the outputs open',
  sets: 'the hardest sets of belts for every design with full throughput for any belts'
} as const;
type BalancerLoad = keyof typeof balancerLoads;

/** Design, its full inputs and its open outputs, numbered from the left. */
const hardSets = balancerSets as unknown as ReadonlyArray<readonly [id: string, inputs: string, outputs: string]>;

/** Which halves meet: the same side, opposite sides, and every second belt with the last ones. */
const balancerHalves: ReadonlyArray<(ports: readonly BlockPort[]) => readonly BlockPort[]> = [
  (ports) => ports.slice(0, Math.ceil(ports.length / 2)), (ports) => ports.slice(Math.floor(ports.length / 2)), (ports) => ports.filter((_, index) => index % 2 === 0)
];
const balancerMeetings = [[0, 0], [0, 1], [2, 1]] as const;

function balancerBook(tier: BeltTier, load: BalancerLoad, catalog: IGameDataCatalog): ExportArtifact {
  const codec = new BlueprintCodec();
  const layouts = standBalancers.filter((design) => balancerSupportsTier(design, tier)).flatMap((design): SpatialBlueprintIR[] => {
    const layout = standBalancerLayout(design, tier, catalog, 'iron-plate');
    const ports = layout.ports!;
    if (load === 'full') return [{ ...layout, label: design.id }];
    const inputs = ports.filter(({ direction }) => direction === 'in');
    const outputs = ports.filter(({ direction }) => direction === 'out');
    /** The belts of a port that is left out stay as they are: an input empty, an output full. */
    const through = (from: readonly BlockPort[], to: readonly BlockPort[], promised: number, label: string): SpatialBlueprintIR => {
      const planned = from[0]!.capacity * Math.min(from.length, to.length) * promised;
      return {
        ...layout, label,
        ports: [...from.map((port) => ({ ...port, ratePerSecond: planned / from.length })), ...to.map((port) => ({ ...port, ratePerSecond: planned / to.length }))]
      };
    };
    if (load === 'single') return [through(inputs.slice(0, 1), outputs, design.throughputUnlimited ? 1 : design.worstOpen ?? 0.5, design.id)];
    const chosen = (list: readonly BlockPort[], numbers: string) => [...numbers].map((number) => list[Number(number) - 1]!);
    if (load === 'sets') {
      return hardSets.filter(([id]) => id === design.id).map(([, from, to]) => {
        const label = `${design.id} in ${from} out ${to}`;
        return { ...through(chosen(inputs, from), chosen(outputs, to), 1, label), id: `${layout.id}-${from}-${to}` };
      });
    }
    if (outputs.length === 1) return [];
    return balancerMeetings.map(([from, to], index) => ({
      ...through(balancerHalves[from]!(inputs), balancerHalves[to]!(outputs), design.throughputUnlimited ? 1 : design.worstAny ?? 0.5, `${design.id} part ${index + 1}`),
      id: `${layout.id}-part-${index + 1}`
    }));
  });
  return {
    mode: 'blueprint-book', blueprintString: codec.encodeBook(`Balancers ${tier}`, layouts, catalog),
    blocks: layouts.map((spatial) => ({ blockId: spatial.id, label: spatial.label, spatial, blueprintString: codec.encode(spatial, catalog) }))
  };
}

/** Ore under drills does not run out during the run. */
const ORE_PER_TILE = 1_000_000;

/** Six wells scattered as on a map with the same 50 % yield: the stand puts all deposits with one amount. */
const oilWells = [[-12, 4], [0, 0], [9, 7], [2, 14], [-7, 17], [16, -2]].map(([tx, ty]) => ({ tx: tx!, ty: ty!, yieldPercent: 50 }));

/**
 * Mining sites. The lane spare is deliberately zero: 30 drills at 0.5/s are exactly a yellow belt, so a shortfall on any
 * lane shows at once. `productivityLevel` 3 — +30 % bonus from three finished technologies.
 */
const miningScenarios: ReadonlyArray<{ id: string; label: string; request: MiningFieldRequest; productivityBonus?: number }> = [
  { id: 'iron-15-yellow', label: '15 iron-ore/s, full yellow belt', request: { resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 15 } },
  {
    id: 'iron-20-small-poles', label: '20 iron-ore/s, 2 yellow belts, small poles',
    request: { resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 20, poleId: 'small-electric-pole' }
  },
  {
    id: 'copper-60-red-prod3', label: '60 copper-ore/s, 2 full red belts, mining productivity 3', productivityBonus: 0.3,
    request: { resourceId: 'copper-ore', beltTier: 'red', ratePerSecond: 60, productivityLevel: 3 }
  },
  {
    id: 'coal-area-30x30', label: 'coal, 30×30 site, yellow belts',
    request: { resourceId: 'coal', beltTier: 'yellow', area: { width: 30, height: 30 } }
  },
  { id: 'uranium-5', label: '5 uranium-ore/s with acid, yellow belt', request: { resourceId: 'uranium-ore', beltTier: 'yellow', ratePerSecond: 5 } },
  {
    // A chain of 24 drills passing acid to each other, and whether ore from productivity takes acid.
    id: 'uranium-15-prod3', label: '15 uranium-ore/s with acid, full yellow belt, mining productivity 3', productivityBonus: 0.3,
    request: { resourceId: 'uranium-ore', beltTier: 'yellow', ratePerSecond: 15, productivityLevel: 3 }
  }
];

/**
 * Robot factories. Plates arrive into west edge chests, east requesters take products.
 * Circuits, science and gears check intermediates between machines, science 1 — tier one machines and slow inserters,
 * smelting — furnaces without a recipe that take ore and coal from one requester, research — speed and cargo bonuses.
 */
const robotScenarios: ReadonlyArray<{ id: string; label: string; robots: RobotScenario }> = [
  {
    id: 'circuits-5', label: '5 electronic-circuit/s from plates, assembling-machine-2',
    robots: { targets: [{ itemId: 'electronic-circuit', ratePerSecond: 5 }], rawItems: ['iron-plate', 'copper-plate'] }
  },
  {
    id: 'logistic-science-1', label: '1 logistic-science-pack/s from plates, assembling-machine-2',
    robots: { targets: [{ itemId: 'logistic-science-pack', ratePerSecond: 1 }], rawItems: ['iron-plate', 'copper-plate'] }
  },
  {
    id: 'automation-science-1-am1', label: '1 automation-science-pack/s from plates, assembling-machine-1',
    robots: { targets: [{ itemId: 'automation-science-pack', ratePerSecond: 1 }], rawItems: ['iron-plate', 'copper-plate'], options: { assemblerTier: 1 } }
  },
  {
    id: 'gears-10', label: '10 iron-gear-wheel/s from plates, assembling-machine-2',
    robots: { targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 10 }], rawItems: ['iron-plate'] }
  },
  {
    id: 'iron-plate-5-steel', label: '5 iron-plate/s from ore and coal, steel-furnace',
    robots: { targets: [{ itemId: 'iron-plate', ratePerSecond: 5 }], rawItems: ['iron-ore', 'coal'] }
  },
  {
    id: 'circuits-5-research', label: '5 electronic-circuit/s, robot speed 1–2 and cargo 1',
    robots: {
      targets: [{ itemId: 'electronic-circuit', ratePerSecond: 5 }], rawItems: ['iron-plate', 'copper-plate'],
      request: { researchedTechnologies: ['worker-robots-speed-1', 'worker-robots-speed-2', 'worker-robots-storage-1'] }
    }
  }
];

/**
 * Robot factories with fluids: a pipe along the machine shelf from the west edge. Sulfur has two fluids and no input
 * inserter, large plastic has several shelves where the pipe passes under unused outputs of the upper shelf's chemical
 * plants, the rocket stays in the silo.
 */
const pipedRobotScenarios: ReadonlyArray<{ id: string; label: string; robots: RobotScenario }> = [
  { id: 'plastic-20', label: '20 plastic-bar/s, gas by pipe', robots: { targets: [{ itemId: 'plastic-bar', ratePerSecond: 20 }], rawItems: [] } },
  { id: 'sulfur-5', label: '5 sulfur/s, water and gas by pipes', robots: { targets: [{ itemId: 'sulfur', ratePerSecond: 5 }], rawItems: [] } },
  { id: 'battery-2', label: '2 battery/s from plates', robots: { targets: [{ itemId: 'battery', ratePerSecond: 2 }], rawItems: ['iron-plate', 'copper-plate'] } },
  { id: 'processing-unit-0.5', label: '0.5 processing-unit/s from plates', robots: { targets: [{ itemId: 'processing-unit', ratePerSecond: 0.5 }], rawItems: ['iron-plate', 'copper-plate'] } },
  { id: 'electric-engine-1', label: '1 electric-engine-unit/s from plates', robots: { targets: [{ itemId: 'electric-engine-unit', ratePerSecond: 1 }], rawItems: ['iron-plate', 'copper-plate', 'steel-plate'] } },
  { id: 'rocket-part-0.05', label: '0.05 rocket-part/s from ready blocks', robots: { targets: [{ itemId: 'rocket-part', ratePerSecond: 0.05 }], rawItems: ['low-density-structure', 'processing-unit'] } }
];

/**
 * Steam stations. 35.698 MW is exactly 20 boilers : 40 engines (36 MW, up to 0.302 MW of it taken by own inserters).
 * Solid fuel and wood check catalog fuel and fast inserters. A module is limited by the fuel belt (58.9 MW — a full
 * yellow belt of coal, 30 MW on wood is already two) or by the pump (357 MW — 200 boilers and 1 200 water/s from one).
 */
const steamScenarios: ReadonlyArray<{ id: string; label: string; request: SteamPlantRequest }> = [
  { id: 'steam-1-20-40', label: '35.698 MW steam: 20 boilers, 40 engines, coal', request: { powerMW: 35.698, beltTier: 'yellow' } },
  { id: 'steam-36', label: '36 MW steam: 21 boilers, 41 engines, coal', request: { powerMW: 36, beltTier: 'yellow' } },
  { id: 'steam-2-small', label: '2 MW steam: 2 boilers, 3 engines, coal', request: { powerMW: 2, beltTier: 'yellow' } },
  {
    id: 'steam-30-wood-red', label: '30 MW steam on wood: fast inserters, red belt',
    request: { powerMW: 30, beltTier: 'red', fuelItemId: 'wood' }
  },
  {
    id: 'steam-20-solid-fuel', label: '20 MW steam on solid fuel',
    request: { powerMW: 20, beltTier: 'yellow', fuelItemId: 'solid-fuel' }
  },
  { id: 'steam-58.9-full-belt', label: '58.9 MW steam: 33 boilers on one yellow belt of coal', request: { powerMW: 58.9, beltTier: 'yellow' } },
  { id: 'steam-100-two-modules', label: '100 MW steam: 2 coal belts, 2 pumps', request: { powerMW: 100, beltTier: 'yellow' } },
  {
    id: 'steam-30-wood-yellow', label: '30 MW steam on wood: two yellow belts',
    request: { powerMW: 30, beltTier: 'yellow', fuelItemId: 'wood' }
  },
  {
    id: 'steam-357-one-pump', label: '357 MW steam on solid fuel: 1 pump, 200 boilers, 400 engines',
    request: { powerMW: 356.98, beltTier: 'blue', fuelItemId: 'solid-fuel' }
  }
];

/**
 * Solar stations: Nauvis 2.1.25 cycle (420 s / 25 200 ticks, ratio 0.84672).
 * 1.05 MW checks the exact boundary 25 panels : 22 accumulators (while 25:21 from 1.1 drops by 0.84 MJ).
 */
const solarScenarios: ReadonlyArray<{ id: string; label: string; request: SolarPlantRequest }> = [
  { id: 'solar-0.5mw', label: '0.5 MW solar: 12 panels, 11 accumulators, substation', request: { powerMW: 0.5 } },
  { id: 'solar-1mw', label: '1 MW solar: 24 panels, 21 accumulators, 18×18 substation', request: { powerMW: 1 } },
  { id: 'solar-1.05mw', label: '1.05 MW solar: 25 panels, 22 accumulators (check of the 2.1.25 cycle)', request: { powerMW: 1.05 } },
  { id: 'solar-10mw', label: '10 MW solar: 239 panels, 202 accumulators, 12 substations', request: { powerMW: 10 } },
  {
    id: 'solar-1mw-small', label: '1 MW solar on small poles (small-electric-pole)',
    request: { powerMW: 1, poleId: 'small-electric-pole' }
  }
];

/**
 * Nuclear stations: 1×1..2×5 with neighbour bonus, heat conduction ΔT = 1 + P/15 °C,
 * 1:10 water:steam and removal of spent fuel cells. 2×5 (1439 MW) checks 2 offshore pumps.
 */
const nuclearScenarios: ReadonlyArray<{ id: string; label: string; request: NuclearPlantRequest }> = [
  { id: 'nuclear-1x1', label: '39.9 MW nuclear: 1×1 reactor (40 MW thermal, 4 exchangers, 7 turbines)', request: { powerMW: 39.9, beltTier: 'yellow' } },
  { id: 'nuclear-1x2', label: '159.9 MW nuclear: 1×2 reactors (160 MW thermal, 16 exchangers, 28 turbines)', request: { powerMW: 159.9, beltTier: 'yellow' } },
  { id: 'nuclear-1x3', label: '279 MW nuclear: 1×3 reactors (280 MW thermal, 28 exchangers, 48 turbines)', request: { powerMW: 279, beltTier: 'yellow' } },
  { id: 'nuclear-2x2', label: '479 MW nuclear: 2×2 reactors (480 MW thermal, 48 exchangers, 84 turbines)', request: { powerMW: 479, beltTier: 'yellow' } },
  { id: 'nuclear-2x4', label: '1119 MW nuclear: 2×4 reactors (1120 MW thermal, 112 exchangers, 194 turbines)', request: { powerMW: 1119, beltTier: 'yellow' } },
  { id: 'nuclear-2x5', label: '1439 MW nuclear: 2×5 reactors (1440 MW thermal, 144 exchangers, 248 turbines, 2 pumps)', request: { powerMW: 1439, beltTier: 'yellow' } }
];

const balancerScenarios = (['yellow', 'red', 'blue'] as const).flatMap((tier) => (['full', 'single', 'part', 'sets'] as const).map((load): VerifyScenario => ({
  id: `balancers-${tier}-${load}`, label: `Balancers, belts ${tier}: ${balancerLoads[load]}`,
  default: false, gameVersion: 'vanilla-2.0', artifact: (catalog) => balancerBook(tier, load, catalog)
})));

/** Measurement for `PassingConsumerRule`: one scenario per inserter type, measurement 20 game min. */
const passingScenarios = Object.keys(passingArms).map((armId): VerifyScenario => ({
  id: `passing-consumer-${armId}`, label: `Consumer the belt passes without queueing: ${armId} (PassingConsumerRule)`,
  default: false, gameVersion: 'vanilla-2.0', artifact: (catalog) => passingConsumerBook(armId, catalog),
  plannedSupply: true, table: (report, catalog) => passingTable(armId, report, catalog),
  warmupTicks: 18_000, maxWarmupTicks: 18_000, measureTicks: 72_000
}));

export const SCENARIOS: readonly VerifyScenario[] = [
  ...balancerScenarios,
  ...passingScenarios,
  {
    id: 'calibration',
    label: 'Stand calibration: belts of 15/30/45 items/s',
    default: true,
    calibration: true,
    gameVersion: 'vanilla-2.0',
    artifact: calibrationBelts,
    // A 12-tile belt fills in seconds, so there is no point waiting for settling.
    warmupTicks: 1800,
    maxWarmupTicks: 1800,
    measureTicks: 3600
  },
  {
    id: 'iron-plate-30',
    label: '30 iron-plate/s, modular book (steel furnaces, yellow belts)',
    default: true,
    gameVersion: 'vanilla-2.0',
    intent: { targetItem: 'iron-plate', targetRate: 30, options: unmoduled }
  },
  {
    id: 'electronic-circuit-15-compact',
    label: '15 electronic-circuit/s, compact-factory (yellow belts, no modules)',
    default: true,
    gameVersion: 'vanilla-2.0',
    intent: { layoutMode: 'compact-factory', targets: [{ itemId: 'electronic-circuit', ratePerSecond: 15 }], options: unmoduled }
  },
  {
    id: 'processing-unit-2-compact',
    label: '2 processing-unit/s, compact-factory (yellow belts, no modules)',
    default: true,
    gameVersion: 'vanilla-2.0',
    intent: { layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }], options: unmoduled }
  },
  {
    id: 'electronic-circuit-45-main-bus',
    label: '45 electronic-circuit/s, main-bus (yellow belts, no modules)',
    default: true,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus', targets: [{ itemId: 'electronic-circuit', ratePerSecond: 45 }],
      options: { ...unmoduled, modulePreset: 'none' }
    }
  },
  {
    id: 'processing-unit-2-compact-beaconed',
    label: '2 processing-unit/s, compact-factory (red belts, beacons and T3 modules)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }], options: beaconedRed }
  },
  {
    id: 'processing-unit-2-compact-beaconed-auto',
    label: '2 processing-unit/s, compact-factory, beaconDensity=auto (red belts, 8b+4b+DI)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'compact-factory',
      targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }],
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact' }
    }
  },
  {
    id: 'processing-unit-2-book',
    label: '2 processing-unit/s, modular book (each block separately)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targetItem: 'processing-unit', targetRate: 2, options: unmoduled }
  },
  // Science packs in compact-factory built from workshops (over 12 blocks), and three more flat ones
  // whose blueprints changed by channels from routes and placement search.
  ...(['automation', 'logistic', 'military', 'chemical', 'production', 'utility'] as const).map((pack): VerifyScenario => ({
    id: `${pack}-science-pack-compact`,
    label: `1 ${pack}-science-pack/s, compact-factory${['chemical', 'production', 'utility'].includes(pack) ? ' with workshops' : ''} (red belts, beacons and T3 modules)`,
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'compact-factory',
      targets: [{ itemId: `${pack}-science-pack`, ratePerSecond: 1 }],
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact' }
    },
    warmupTicks: 36_000,
    // utility-pack reaches plan in ~30 min (limiters on the splits before blocks), the 6 h limit is removed.
    maxWarmupTicks: 432_000
  })),
  // Intermediates brought in ready (`options.suppliedItems`) are input ports of the factory.
  ...([
    ['processing-unit-2-compact-supplied', '2 processing-unit/s from supplied circuits, compact-factory', 'compact-factory', 'processing-unit', 2,
      ['electronic-circuit', 'advanced-circuit']],
    ['chemical-science-pack-1-compact-supplied', '1 chemical-science-pack/s from supplied plates, compact-factory', 'compact-factory', 'chemical-science-pack', 1,
      ['iron-plate', 'copper-plate', 'steel-plate']],
    ['electronic-circuit-15-main-bus-supplied', '15 electronic-circuit/s from supplied plates, main-bus', 'main-bus', 'electronic-circuit', 15,
      ['iron-plate', 'copper-plate']]
  ] as const).map(([id, label, layoutMode, itemId, ratePerSecond, supplied]): VerifyScenario => ({
    id, label: `${label} (yellow belts, no modules)`, default: false, gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode, targets: [{ itemId, ratePerSecond }],
      options: { ...unmoduled, suppliedItems: supplied.map((id) => ({ itemId: id })) }
    }
  })),
  // Large factories whose steady-state verdict a new iteration changed (scoreboard: research1-red-main-bus,
  // research5-blue-main-bus, research5-blue-compact).
  ...([
    ['research-1-main-bus', 'research 1/s, main-bus (red belts, beacons and T3 modules)', 'main-bus', 1, 'red'],
    ['research-5-main-bus-blue', 'research 5/s, main-bus (blue belts, beacons and T3 modules)', 'main-bus', 5, 'blue'],
    ['research-5-compact-blue', 'research 5/s, compact-factory (blue belts, beacons and T3 modules)', 'compact-factory', 5, 'blue']
  ] as const).map(([id, label, layoutMode, rate, belt]): VerifyScenario => ({
    id, label, default: false, gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode, targets: [{ itemId: 'research', ratePerSec: rate }],
      options: { ...beaconedRed, beltTier: belt, beaconDensity: 'auto', optimizationProfile: 'compact' }
    },
    warmupTicks: 36_000,
    maxWarmupTicks: 1_296_000
  })),
  // Buses whose steady-state verdict changed (the stand measures a rejected blueprint with --invalid).
  {
    id: 'processing-unit-2-main-bus',
    label: '2 processing-unit/s, main-bus (red belts, beacons and T3 modules)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }],
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact' }
    },
    warmupTicks: 36_000,
    maxWarmupTicks: 432_000
  },
  {
    id: 'utility-science-pack-main-bus',
    label: '1 utility-science-pack/s, main-bus (red belts, beacons and T3 modules)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'utility-science-pack', ratePerSecond: 1 }],
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact' }
    },
    warmupTicks: 36_000,
    maxWarmupTicks: 1_296_000
  },
  {
    id: 'research-1-compact',
    label: 'research 1/s (60 SPM with labs), compact-factory with workshops (red belts, beacons and T3 modules)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'compact-factory',
      targets: [{ itemId: 'research', ratePerSecond: 1 }],
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact' }
    },
    warmupTicks: 36_000,
    maxWarmupTicks: 1_296_000
  },
  {
    // The same request as the byte lock `pu2-yellow-compact-d1` (red set with yellow belts and density 1).
    id: 'processing-unit-2-compact-yellow-d1',
    label: '2 processing-unit/s, compact-factory, yellow belts without modules, beaconDensity=1 (byte lock)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'compact-factory',
      targets: [{ itemId: 'processing-unit', ratePerSec: 2 }],
      options: { ...beaconedRed, optimizationProfile: 'compact', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2,
        modulePreset: 'none', beaconDensity: 1 }
    }
  },
  {
    // The same request as the "entity guard" budget in tests/integration/main-bus-clustering.test.ts (beaconDensity 1).
    id: 'science-60-spm-main-bus-d1',
    label: '60 SPM (6 science packs), main-bus, beaconDensity=1 (red belts, beacons and T3 modules)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus',
      targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 1 })),
      options: { ...beaconedRed, beaconDensity: 1, optimizationProfile: 'compact' }
    },
    warmupTicks: 36_000,
    maxWarmupTicks: 1_296_000
  },
  {
    id: 'science-60-spm-main-bus',
    label: '60 SPM (6 science packs), main-bus (red belts, beacons and T3 modules)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus',
      targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 1 })),
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact' }
    },
    warmupTicks: 36_000,
    maxWarmupTicks: 1_296_000
  },
  {
    id: 'labs-silo-main-bus',
    label: '60 SPM + labs + 1 rocket-part/s, main-bus with snap (red belts, beacons and T3 modules)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 1 }],
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact', snapToGrid: true }
    },
    // Adaptive warm-up: stops as soon as ports, internal targets and buffer mass balance are steady (limit 6 h).
    warmupTicks: 36_000,
    maxWarmupTicks: 1_296_000
  },
  {
    id: 'web-preset-main-bus',
    label: '60 SPM + labs + 0.1 rocket-part/s, main-bus with snap (web preset)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 0.1 }],
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact', snapToGrid: true }
    },
    warmupTicks: 36_000,
    maxWarmupTicks: 1_296_000
  },
  {
    id: 'sideload-priority',
    label: 'Priority of the straight lane over side-loading',
    default: false,
    gameVersion: 'vanilla-2.0',
    artifact: sideloadPriorityBelts,
    warmupTicks: 1800,
    maxWarmupTicks: 1800,
    measureTicks: 3600
  },
  {
    id: 'belt-rate-limiter',
    label: 'Flow limiter on a belt: 1/s (1 and 2 lanes) and 7.143/s',
    default: false,
    gameVersion: 'vanilla-2.0',
    artifact: beltRateLimiterBelts,
    warmupTicks: 3_600,
    maxWarmupTicks: 3_600,
    measureTicks: 36_000
  },
  {
    id: 'electronic-circuit-di-beaconed',
    label: 'Direct insertion copper-cable → electronic-circuit with r = 1.071',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      targets: [{ itemId: 'electronic-circuit', ratePerSecond: 37 }],
      options: beaconedRed
    }
  },
  {
    id: 'stone-wall-di-beaconed',
    label: 'Local merge stone-wall → military-science-pack by actual demand',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'military-science-pack', ratePerSecond: 1 }],
      options: beaconedRed
    }
  },
  {
    id: 'grenade-di-beaconed',
    label: 'Direct merge grenade → military-science-pack (check of the competing pair)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'military-science-pack', ratePerSecond: 1 }],
      options: beaconedRed
    },
    segmenter: (() => {
      const registry = createDefaultStampRegistry();
      const validation = createStampValidation();
      return new LayoutAwareSegmenter(
        { select: (block, ctx) => registry.select(block, ctx, validation) },
        defaultBlockFusionRules.map((rule) =>
          rule.legacy === false
            ? { ...rule, canFuse: (p, c, ctx) => p.recipeId === 'grenade' && rule.canFuse(p, c, ctx) }
            : rule
        )
      );
    })()
  },
  {
    id: 'transport-belt-di-beaconed',
    label: 'Local merge transport-belt → logistic-science-pack (prodMerged)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'logistic-science-pack', ratePerSecond: 2 }],
      options: beaconedRed
    }
  },
  {
    id: 'productivity-module-di-beaconed',
    label: 'Direct merge productivity-module → production-science-pack',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'production-science-pack', ratePerSecond: 1 }],
      options: beaconedRed
    }
  },
  // Catalog completeness
  {
    id: 'catalog-radar-yellow',
    label: '0.1 radar/s, book (RatePaced, solid inputs)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targets: [{ itemId: 'radar', ratePerSecond: 0.1 }], options: unmoduled }
  },
  {
    id: 'catalog-am2-yellow',
    label: '1 assembling-machine-2/s, book (RatePaced, solid inputs)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targets: [{ itemId: 'assembling-machine-2', ratePerSecond: 1 }], options: unmoduled }
  },
  {
    id: 'catalog-hazard-concrete-yellow',
    label: '1 hazard-concrete/s, book (RatePaced, high concrete rate)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targets: [{ itemId: 'hazard-concrete', ratePerSecond: 1 }], options: unmoduled }
  },
  {
    id: 'catalog-express-belt-yellow',
    label: '0.1 express-transport-belt/s, book (RatePaced with fluid)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targets: [{ itemId: 'express-transport-belt', ratePerSecond: 0.1 }], options: unmoduled }
  },
  {
    id: 'catalog-steel-chest-red',
    label: '1 steel-chest/s, red auto-compact (beacon offset)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      targets: [{ itemId: 'steel-chest', ratePerSecond: 1 }],
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact' }
    }
  },
  {
    id: 'catalog-oil-refinery-yellow',
    label: '0.1 oil-refinery/s, book (WideInput 5 inputs)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targets: [{ itemId: 'oil-refinery', ratePerSecond: 0.1 }], options: unmoduled }
  },
  {
    id: 'catalog-satellite-yellow',
    label: '0.1 satellite/s, book (WideInput 6 inputs)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targets: [{ itemId: 'satellite', ratePerSecond: 0.1 }], options: unmoduled }
  },
  {
    id: 'catalog-uranium-238-yellow',
    label: '1 uranium-238/s from ore, book (CentrifugeStamp + output of by-product U-235)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targets: [{ itemId: 'uranium-238', ratePerSecond: 1 }], options: unmoduled },
    warmupTicks: 36_000,
    measureTicks: 360_000
  },
  {
    id: 'catalog-uranium-235-yellow',
    label: '0.1 uranium-235/s, book (Kovarex with gross ports)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targets: [{ itemId: 'uranium-235', ratePerSecond: 0.1 }], options: unmoduled }
  },
  {
    id: 'catalog-nuclear-fuel-red',
    label: '0.1 nuclear-fuel/s, red auto (centrifuge in Beacon4RowStamp + uranium-processing with a beacon)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      targets: [{ itemId: 'nuclear-fuel', ratePerSecond: 0.1 }],
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact' }
    },
    measureTicks: 360_000
  },
  {
    id: 'catalog-parallel-pumps-yellow',
    label: '1 productivity-module-3/s, light-oil-cracking block (2 parallel pumps)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targets: [{ itemId: 'productivity-module-3', ratePerSecond: 1 }], options: unmoduled },
    onlyBlocks: ['light-oil-cracking']
  },
  {
    id: 'catalog-segmented-manifold-yellow',
    label: '1 fission-reactor-equipment/s, advanced-oil-processing block (segmented collector)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: { targets: [{ itemId: 'fission-reactor-equipment', ratePerSecond: 1 }], options: unmoduled },
    onlyBlocks: ['advanced-oil-processing']
  },
  // Four large factories that went to the main bus before, built by replication (full factory; one module
  // with `--compose module`). The requests are the same as in the scoreboard (`tools/engine-bench/src/scenarios.ts`).
  ...([
    ['pu10-red-compact', '10 processing-unit/s', [{ itemId: 'processing-unit', ratePerSecond: 10 }], 'red'],
    ['research5-blue-compact', 'research 5/s (300 SPM with labs)', [{ itemId: 'research', ratePerSecond: 5 }], 'blue'],
    ['research1-yellow-compact', 'research 1/s (60 SPM with labs)', [{ itemId: 'research', ratePerSecond: 1 }], 'yellow'],
    ['labs-rp01-red-compact', '60 SPM + labs + 0.1 rocket-part/s',
      [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 0.1 }], 'red']
  ] as const).map(([id, what, targets, set]): VerifyScenario => ({
    id: `copies-${id}`,
    label: `${what}, compact-factory by replication (${set === 'yellow' ? 'yellow belts without modules' : `${set === 'red' ? 'red' : 'blue'} belts, beacons and T3 modules`})`,
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'compact-factory', targets: [...targets],
      options: set === 'yellow' ? unmoduled
        : { ...beaconedRed, beltTier: set, beaconDensity: 'auto', optimizationProfile: 'compact' }
    },
    warmupTicks: 36_000,
    maxWarmupTicks: 1_296_000
  })),
  {
    // The request of module `copies-pu10-red-compact` (R/4) without replication and without module port sides —
    // whether the module shortfall comes from port sides or from the layout itself at this rate.
    id: 'copies-pu2.5-red-compact',
    label: '2.5 processing-unit/s, compact-factory (red belts, beacons and T3 modules; pu10 module request without sides)',
    default: false,
    gameVersion: 'vanilla-2.0',
    intent: {
      layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 2.5 }],
      options: { ...beaconedRed, beaconDensity: 'auto', optimizationProfile: 'compact' }
    },
    warmupTicks: 36_000,
    maxWarmupTicks: 1_296_000
  },
  // One control per resource, on its first scenario.
  ...miningScenarios.flatMap(({ id, label, request, productivityBonus }, index) => resourceScenario({
    id: `mining-${id}`, label: `${label}`, resource: request.resourceId,
    mining: { resource: { name: request.resourceId, amount: ORE_PER_TILE }, ...(productivityBonus !== undefined && { productivityBonus }) },
    warmupTicks: 18_000,
    maxWarmupTicks: 108_000
  }, (catalog) => buildMiningField(request, catalog).blueprint,
  miningScenarios.findIndex((other) => other.request.resourceId === request.resourceId) === index)),
  ...resourceScenario({
    id: 'mining-oil-6-wells', label: '6 crude-oil wells with 50 % yield, mining productivity 3', resource: 'crude-oil',
    // `normal` of a deposit is 300 000: half the amount gives 50 % yield.
    mining: { resource: { name: 'crude-oil', amount: 150_000 }, productivityBonus: 0.3 },
    warmupTicks: 18_000,
    maxWarmupTicks: 108_000
  }, (catalog) => buildWellField({ resourceId: 'crude-oil', wells: oilWells, productivityLevel: 3 }, catalog).blueprint, true),
  ...robotScenarios.map(({ id, label, robots }): VerifyScenario => ({
    id: `robots-${id}`, label: `Robot factory: ${label}`, default: false, gameVersion: 'vanilla-2.0', robots,
    // Requesters fill and robots fly out within minutes; then the stand waits for a steady flow.
    warmupTicks: 18_000,
    maxWarmupTicks: 108_000
  })),
  ...pipedRobotScenarios.map(({ id, label, robots }): VerifyScenario => ({
    id: `fluid-robots-${id}`, label: `Robot factory: ${label}`, default: false, gameVersion: 'vanilla-2.0', robots,
    warmupTicks: 18_000,
    maxWarmupTicks: 108_000
  })),
  ...steamScenarios.flatMap(({ id, label, request }) => resourceScenario({
    id: `power-${id}`, label: `${label}`, resource: 'steam',
    power: { plannedMW: request.powerMW, fuel: request.fuelItemId ?? 'coal' },
    // Boilers and engines reach steady state within minutes: the fuel belt is short, water comes from a pump.
    warmupTicks: 18_000,
    maxWarmupTicks: 108_000
  }, (catalog) => buildSteamPlant(request, catalog).blueprint, id === 'steam-2-small')),
  ...solarScenarios.flatMap(({ id, label, request }) => resourceScenario({
    id: `power-${id}`, label: `${label}`, resource: 'solar',
    power: { plannedMW: request.powerMW, dayNight: true }
  }, (catalog) => buildSolarPlant(request, catalog).blueprint, id === 'solar-0.5mw')),
  ...nuclearScenarios.flatMap(({ id, label, request }) => resourceScenario({
    id: `power-${id}`, label: `${label}`, resource: 'nuclear',
    power: {
      plannedMW: request.powerMW,
      fuel: request.fuelItemId ?? 'uranium-fuel-cell',
      spentFuelItemId: request.spentFuelItemId ?? 'depleted-uranium-fuel-cell',
      preheatTemp: 500,
      bootstrapFuel: 1
    },
    warmupTicks: 24_000,
    maxWarmupTicks: 108_000,
    measureTicks: 36_000
  }, (catalog) => buildNuclearPlant(request, catalog).blueprint, id === 'nuclear-1x1')),
  // Cell synthesis probe: the same block with the current stamp and with a library cell.
  ...cellProbes.flatMap(({ id, cellClass, block, intent, only }): VerifyScenario[] => [
    ...(only ? [] : [{
      id: `cell-${id}-now`, label: `${block}: current stamp (probe)`, default: false,
      gameVersion: 'vanilla-2.0' as const, intent, onlyBlocks: [block]
    }]),
    {
      id: `cell-${id}-cell`, label: `${block}: cell ${cellClass} from the library (probe)`, default: false,
      gameVersion: 'vanilla-2.0', intent, onlyBlocks: [block],
      stamps: () => cellProbeRegistry(only ? cellClass : undefined, block)
    }
  ]),
  // A cell from a foundry artifact (`tools/foundry/artifacts`) on the same probe block. It is not in the engine
  // library, so the scenario registry takes the cell straight from the file.
  ...cellProbes.map(({ id, block, intent, foundry }): VerifyScenario => ({
    id: `foundry-${id}`, label: `${block}: foundry cell ${foundry}`, default: false,
    gameVersion: 'vanilla-2.0', intent, onlyBlocks: [block],
    stamps: () => cellProbeRegistry(undefined, block, { ...cellLibrary, cells: [foundryCell(foundry)] })
  }))
];

/** A cell from a foundry artifact: `CellDefinition` with a `provenance` field the stamp does not need. */
export function foundryCell(name: string): CellDefinition {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`../../foundry/artifacts/${name}.json`, import.meta.url).href), 'utf8')) as CellDefinition;
}

/**
 * The default registry with the cell stamp in front; during the probe only for stand scenarios and tests. `only` leaves
 * one cell in the stamp's library. For the `cellBlock` block the default stamps stay silent, so the stand measures the
 * cell even if it is larger than the current stamp; other blocks of the request are built as usual. `source` — another
 * cell library (foundry artifact).
 */
export function cellProbeRegistry(only?: string, cellBlock?: string, source: CellLibrary = cellLibrary): StampRegistry {
  const { strategies, fallbacks } = defaultStampStrategies();
  const library = only ? { ...source, cells: source.cells.filter(({ id }) => id === only) } : source;
  const silence = (strategy: IStampStrategy): IStampStrategy => cellBlock === undefined ? strategy : {
    id: strategy.id,
    score: (block, ctx) => (block.id === cellBlock ? 0 : strategy.score(block, ctx)),
    build: (block, ctx) => strategy.build(block, ctx)
  };
  return new StampRegistry([new CellRowStamp(library), ...strategies.map(silence)], fallbacks.map(silence));
}
