/**
 * Synthetic edge blueprints covering all diagnostic codes of `LaneFlowValidationRule`,
 * `SteadyStateOverdrawRule` (both iterations), `BeltRoutingRule` (belt network, splitters, composition corridors),
 * `WarmupTimeRule` and `ThroughputValidationRule` (belts, inserters, beacons, ports, pipe segments and pumps).
 */
import type { CompactBlueprint } from '@fbs/engine';
import {
  beaconItems, buildBeltRateLimiter, buildLaneNetwork, detectBeltRateLimits, EngineOrchestrator, productionLoadout
} from '@fbs/engine';
import type { LaneEdge, LaneNode } from '@fbs/engine';
import type {
  BlockPort, BlueprintWire, CardinalDir, IGameDataCatalog, PlacedEntity, PortSpec, ProductionIntent, ProductionNode,
  SpatialBlueprintIR
} from '@fbs/ir';

export interface SyntheticCase {
  name: string;
  bp: SpatialBlueprintIR;
}

const port = (id: string, itemId: string, ratePerSec: number, side: PortSpec['side'], offsetTile: number, isFluid = false): PortSpec =>
  ({ id, itemId, isFluid, ratePerSec, laneCount: 1, side, offsetTile });

const row = (from: number, to: number, ty: number, dir: CardinalDir = 'E'): Array<[number, number, CardinalDir]> =>
  Array.from({ length: to - from + 1 }, (_, dx) => [from + dx, ty, dir]);

function sketch(id: string, width: number, height: number, parts: {
  belts: Array<[number, number, CardinalDir]>;
  undergrounds?: Array<[number, number, CardinalDir, 'input' | 'output' | undefined]>;
  splitters?: Array<{ tx: number; ty: number; dir?: CardinalDir; inPrio?: 'left' | 'right'; outPrio?: 'left' | 'right'; filter?: string }>;
  machines?: Array<{ prototypeId?: string; tx: number; ty: number; recipeId?: string; dir?: CardinalDir }>;
  inserters?: Array<{ prototypeId?: string; tx: number; ty: number; dir: CardinalDir }>;
  inputs: PortSpec[];
  outputs?: PortSpec[];
  production?: ProductionNode[];
}): SpatialBlueprintIR {
  const entities: PlacedEntity[] = [];
  const add = (entity: Omit<PlacedEntity, 'id'>) => entities.push({ id: entities.length + 1, ...entity });
  for (const [tx, ty, dir] of parts.belts) add({ prototypeId: 'transport-belt', tx, ty, dir });
  for (const [tx, ty, dir, undergroundType] of parts.undergrounds ?? []) {
    add({ prototypeId: 'underground-belt', tx, ty, dir, ...(undergroundType && { undergroundType }) });
  }
  for (const s of parts.splitters ?? []) {
    add({
      prototypeId: 'splitter',
      tx: s.tx,
      ty: s.ty,
      dir: s.dir ?? 'E',
      ...(s.inPrio && { splitterInputPriority: s.inPrio }),
      ...(s.outPrio && { splitterOutputPriority: s.outPrio }),
      ...(s.filter && { splitterFilterItemId: s.filter })
    });
  }
  for (const m of parts.machines ?? []) {
    add({
      prototypeId: m.prototypeId ?? 'assembling-machine-2',
      tx: m.tx,
      ty: m.ty,
      dir: m.dir ?? 'N',
      ...(m.recipeId && { recipeId: m.recipeId })
    });
  }
  for (const ins of parts.inserters ?? []) {
    add({ prototypeId: ins.prototypeId ?? 'fast-inserter', tx: ins.tx, ty: ins.ty, dir: ins.dir });
  }
  return {
    id,
    label: id,
    width,
    height,
    entities,
    inputs: parts.inputs,
    outputs: parts.outputs ?? [],
    ...(parts.production && { production: parts.production })
  };
}

function overdrawSketch(limiterRate?: number): SpatialBlueprintIR {
  const entities: PlacedEntity[] = [];
  const wires: BlueprintWire[] = [];
  const add = (entity: Omit<PlacedEntity, 'id'>): PlacedEntity => {
    const placed: PlacedEntity = { id: entities.length + 1, ...entity };
    entities.push(placed);
    return placed;
  };
  const belt = (tx: number, ty: number, dir: CardinalDir, cb?: PlacedEntity['controlBehavior']) =>
    add({ prototypeId: 'transport-belt', tx, ty, dir, ...(cb && { controlBehavior: cb }) });

  belt(0, 6, 'E');
  belt(1, 6, 'E');
  add({ prototypeId: 'splitter', tx: 2, ty: 5, dir: 'E', splitterOutputPriority: 'left' });
  belt(3, 5, 'N');
  for (let tx = 3; tx <= 8; tx++) belt(tx, 4, 'E');
  add({ prototypeId: 'assembling-machine-2', tx: 4, ty: 0, dir: 'N', recipeId: 'iron-gear-wheel' });
  add({ prototypeId: 'fast-inserter', tx: 5, ty: 3, dir: 'S' });
  add({ prototypeId: 'fast-inserter', tx: 7, ty: 1, dir: 'W' });
  const limiter = limiterRate !== undefined
    ? buildBeltRateLimiter(limiterRate, { tx: 8, ty: 2, dir: 'E' }, { tx: 10, ty: 2, dir: 'E' })
    : undefined;
  for (let tx = 8; tx <= 14; tx++) {
    const b = belt(tx, 1, 'E', tx === 10 ? limiter?.beltControlBehavior : undefined);
    if (tx === 10 && limiter) {
      const arith = add(limiter.arithmetic);
      const dec = add(limiter.decider);
      wires.push(...limiter.wires(b.id, arith.id, dec.id));
    }
  }
  for (let tx = 3; tx <= 12; tx++) belt(tx, 6, 'E');
  add({ prototypeId: 'assembling-machine-2', tx: 9, ty: 8, dir: 'N', recipeId: 'pipe' });
  add({ prototypeId: 'fast-inserter', tx: 10, ty: 7, dir: 'N' });
  add({ prototypeId: 'fast-inserter', tx: 12, ty: 9, dir: 'W' });
  for (let tx = 13; tx <= 14; tx++) belt(tx, 9, 'E');
  add({ prototypeId: 'substation', tx: 12, ty: 3, dir: 'N' });

  const production: ProductionNode[] = [
    {
      id: 'gear', recipeId: 'iron-gear-wheel', machineId: 'assembling-machine-2',
      exactMachineCount: 2 / 3, ceilMachineCount: 1,
      inputs: [{ itemId: 'iron-plate', ratePerSec: 2, isFluid: false }],
      outputs: [{ itemId: 'iron-gear-wheel', ratePerSec: 1, isFluid: false }]
    },
    {
      id: 'pipe', recipeId: 'pipe', machineId: 'assembling-machine-2',
      exactMachineCount: 2 / 3, ceilMachineCount: 1,
      inputs: [{ itemId: 'iron-plate', ratePerSec: 1, isFluid: false }],
      outputs: [{ itemId: 'pipe', ratePerSec: 1, isFluid: false }]
    }
  ];
  return {
    id: limiterRate !== undefined ? 'synth-overdraw-limited' : 'synth-overdraw-raw',
    label: 'overdraw',
    width: 15,
    height: 11,
    entities,
    ...(wires.length && { wires }),
    inputs: [port('iron-in', 'iron-plate', 3, 'left', 6)],
    outputs: [port('gear-out', 'iron-gear-wheel', 1, 'right', 1), port('pipe-out', 'pipe', 1, 'right', 9)],
    production
  };
}

export function buildSyntheticCases(): SyntheticCase[] {
  const cases: SyntheticCase[] = [];

  // 1. LANE_UNMODELED_SIDELOAD: perpendicular belt entering an underground-belt input
  cases.push({
    name: 'synth:unmodeled-sideload',
    bp: sketch('synth-unmodeled-sideload', 6, 3, {
      belts: [[0, 1, 'E'], [2, 0, 'S'], [5, 1, 'E']],
      undergrounds: [[2, 1, 'E', 'input'], [4, 1, 'E', 'output']],
      inputs: [port('a', 'iron-plate', 4, 'left', 1), port('b', 'iron-plate', 2, 'top', 2)],
      outputs: [port('o1', 'iron-plate', 6, 'right', 1)]
    })
  });

  // 2. LANE_CYCLE: 2x2 belt loop
  cases.push({
    name: 'synth:lane-cycle',
    bp: sketch('synth-lane-cycle', 4, 4, {
      belts: [[1, 1, 'E'], [2, 1, 'S'], [2, 2, 'W'], [1, 2, 'N'], [0, 1, 'E']],
      inputs: [port('in', 'iron-plate', 2, 'left', 1)]
    })
  });

  // 3. LANE_MIX (error)
  cases.push({
    name: 'synth:lane-mix',
    bp: sketch('synth-lane-mix', 8, 6, {
      belts: [[2, 0, 'S'], ...row(0, 7, 1)],
      machines: [{ tx: 3, ty: 3, recipeId: 'electronic-circuit' }],
      inserters: [{ tx: 4, ty: 2, dir: 'N' }],
      inputs: [port('iron', 'iron-plate', 2, 'left', 1), port('cable', 'copper-cable', 4, 'top', 2)]
    })
  });

  // 4. Filter splitter separates mixed lane before use (valid, no LANE_MIX)
  cases.push({
    name: 'synth:filter-splitter-ok',
    bp: sketch('synth-filter-splitter-ok', 7, 4, {
      belts: [[1, 0, 'S'], [0, 1, 'E'], [1, 1, 'E'], [3, 1, 'E'], [4, 1, 'E'], [3, 2, 'E'], [4, 2, 'E']],
      splitters: [{ tx: 2, ty: 1, outPrio: 'left', filter: 'iron-plate' }],
      inputs: [port('iron', 'iron-plate', 4, 'left', 1), port('copper', 'copper-plate', 4, 'top', 1)],
      outputs: [port('o-iron', 'iron-plate', 4, 'right', 1), port('o-copper', 'copper-plate', 4, 'right', 2)]
    })
  });

  // 5. LANE_OVERLOAD + LANE_STARVATION (unreroutable)
  const starvMachines = [2, 5, 8, 11, 14].map((tx) => ({ tx, ty: 3, recipeId: 'iron-gear-wheel' }));
  cases.push({
    name: 'synth:lane-overload-starvation',
    bp: sketch('synth-lane-overload-starvation', 18, 6, {
      belts: [[1, 0, 'S'], ...row(0, 17, 1)],
      machines: starvMachines,
      inserters: starvMachines.map((m) => ({ tx: m.tx + 1, ty: 2, dir: 'N' as const })),
      inputs: [port('side', 'iron-plate', 14, 'top', 1)]
    })
  });

  // 6. LANE_BUSY_DROP: upstream belt carries > 63% of 7.5/s (e.g. 6/s on one lane), arm drops > 1/s
  cases.push({
    name: 'synth:lane-busy-drop',
    bp: sketch('synth-lane-busy-drop', 10, 6, {
      belts: [[1, 0, 'S'], ...row(0, 9, 1)],
      machines: [{ tx: 3, ty: 3, recipeId: 'iron-gear-wheel' }],
      inserters: [{ tx: 4, ty: 2, dir: 'S' }],
      inputs: [port('side', 'iron-gear-wheel', 6, 'top', 1)],
      outputs: [port('out', 'iron-gear-wheel', 7.5, 'right', 1)],
      production: [{
        id: 'gear', recipeId: 'iron-gear-wheel', machineId: 'assembling-machine-2',
        exactMachineCount: 1, ceilMachineCount: 1,
        inputs: [{ itemId: 'iron-plate', ratePerSec: 3, isFluid: false }],
        outputs: [{ itemId: 'iron-gear-wheel', ratePerSec: 1.5, isFluid: false }]
      }]
    })
  });

  // 7. LANE_WRONG_OUTPUT_RESOURCE + LANE_OUTPUT_SHORTFALL
  cases.push({
    name: 'synth:wrong-output-and-shortfall',
    bp: sketch('synth-wrong-output-and-shortfall', 6, 2, {
      belts: [[2, 0, 'S'], ...row(0, 5, 1)],
      inputs: [port('pu', 'processing-unit', 2, 'left', 1), port('ac', 'advanced-circuit', 1, 'top', 2)],
      outputs: [port('out', 'processing-unit', 3, 'right', 1)]
    })
  });

  // 8. Underground belt pair + splitter input priority + steady-state overdraw raw vs limited
  cases.push({ name: 'synth:overdraw-raw', bp: overdrawSketch() });
  cases.push({ name: 'synth:overdraw-limited', bp: overdrawSketch(1.0) });

  // 9. Direct insertion + steady state + retaining lab recipe without outputs
  cases.push({
    name: 'synth:direct-insertion-and-lab',
    bp: sketch('synth-di-lab', 14, 7, {
      belts: [[0, 1, 'E'], [1, 1, 'E'], [3, 1, 'E'], [4, 1, 'E'], [3, 2, 'E'], [4, 2, 'E'], ...row(5, 13, 1)],
      splitters: [{ tx: 2, ty: 1, outPrio: 'left' }],
      machines: [
        { tx: 4, ty: 3, recipeId: 'automation-science-pack' },
        { prototypeId: 'lab', tx: 8, ty: 3, recipeId: 'research' }
      ],
      inserters: [
        { tx: 5, ty: 2, dir: 'S' },
        { tx: 7, ty: 4, dir: 'W' }
      ],
      inputs: [port('in', 'copper-plate', 5, 'left', 1)],
      outputs: [],
      production: [
        {
          id: 'auto', recipeId: 'automation-science-pack', machineId: 'assembling-machine-2',
          exactMachineCount: 0.5, ceilMachineCount: 1,
          inputs: [{ itemId: 'copper-plate', ratePerSec: 0.1, isFluid: false }],
          outputs: [{ itemId: 'automation-science-pack', ratePerSec: 0.1, isFluid: false }]
        },
        {
          id: 'lab', recipeId: 'research', machineId: 'lab',
          exactMachineCount: 0.5, ceilMachineCount: 1,
          inputs: [{ itemId: 'automation-science-pack', ratePerSec: 0.1, isFluid: false }],
          outputs: [{ itemId: 'research', ratePerSec: 0.1, isFluid: false }]
        }
      ]
    })
  });

  // 10. Non-strict LaneFlow sketch (insufficient input supply + lane limit)
  cases.push({
    name: 'synth:non-strict-starvation',
    bp: sketch('synth-non-strict-starvation', 12, 6, {
      belts: [[1, 0, 'S'], ...row(0, 11, 1)],
      machines: [{ tx: 2, ty: 3, recipeId: 'iron-gear-wheel' }, { tx: 6, ty: 3, recipeId: 'iron-gear-wheel' }],
      inserters: [{ tx: 3, ty: 2, dir: 'N' }, { tx: 7, ty: 2, dir: 'N' }],
      inputs: [port('in', 'iron-plate', 8, 'top', 1)]
    })
  });

  // 11. BeltRoutingRule: underground pairs (untyped, input without output, output without input).
  cases.push({
    name: 'synth:underground-pairs',
    bp: sketch('synth-underground-pairs', 12, 4, {
      belts: [[0, 1, 'E'], [8, 2, 'E']],
      undergrounds: [[1, 1, 'E', 'input'], [3, 2, 'E', undefined], [6, 2, 'E', 'output'], [10, 1, 'W', 'input'], [9, 1, 'W', 'output']],
      inputs: [port('in', 'iron-plate', 4, 'left', 1)],
      outputs: [port('out', 'iron-plate', 4, 'right', 1)]
    })
  });

  // 11a. Opposite pairs of one row: apart (valid), crossed, one inside the other, and of another tier (valid).
  cases.push({
    name: 'synth:underground-opposite',
    bp: sketch('synth-underground-opposite', 10, 5, {
      belts: [[0, 0, 'E'], [9, 0, 'W'], [0, 1, 'E'], [0, 2, 'E'], [0, 3, 'E']],
      undergrounds: [
        [1, 0, 'E', 'input'], [3, 0, 'E', 'output'], [5, 0, 'W', 'output'], [8, 0, 'W', 'input'],
        [1, 1, 'E', 'input'], [3, 1, 'W', 'output'], [5, 1, 'E', 'output'], [7, 1, 'W', 'input'],
        [1, 2, 'E', 'input'], [2, 2, 'W', 'output'], [4, 2, 'W', 'input'], [5, 2, 'E', 'output'],
        [1, 3, 'E', 'input'], [2, 3, 'N', 'input'], [4, 3, 'E', 'output']
      ],
      inputs: [0, 1, 2, 3].map((y) => port(`in${y}`, 'iron-plate', 4, 'left', y))
    })
  });

  // 11b. Belts at outside ports: into the block and out of it (valid), and each of them the other way round; sideways only for an output.
  cases.push({
    name: 'synth:port-directions',
    bp: sketch('synth-port-directions', 8, 6, {
      belts: [...row(0, 7, 0), ...row(0, 7, 2, 'W'), [2, 5, 'E'], [3, 5, 'E'], [6, 5, 'S']],
      inputs: [port('in', 'iron-plate', 4, 'left', 0), port('against', 'copper-plate', 4, 'left', 2), port('turn', 'coal', 1, 'bottom', 2)],
      outputs: [
        port('out', 'iron-plate', 4, 'right', 0), port('back', 'copper-plate', 4, 'right', 2),
        port('aside', 'coal', 1, 'bottom', 3), port('down', 'stone', 1, 'bottom', 6)
      ]
    })
  });

  // 12. BeltRoutingRule: two ingredients side-loaded onto one belt, then a splitter (mixing belt and splitter),
  // a T junction (allowed) and a product dropped onto an ingredient belt.
  cases.push({
    name: 'synth:belt-flow-mix',
    bp: sketch('synth-belt-flow-mix', 14, 10, {
      belts: [
        ...row(0, 3, 1), [2, 0, 'S'], [5, 1, 'E'], [5, 2, 'E'], [6, 1, 'E'], [6, 2, 'E'],
        [9, 0, 'S'], [9, 2, 'N'], [9, 1, 'E'], [10, 1, 'E'], [11, 1, 'E'],
        ...row(0, 13, 6)
      ],
      splitters: [{ tx: 4, ty: 1 }],
      machines: [{ tx: 4, ty: 7, recipeId: 'iron-gear-wheel' }],
      inserters: [{ tx: 5, ty: 6 + 0, dir: 'S' }],
      inputs: [
        port('iron', 'iron-plate', 4, 'left', 1), port('copper', 'copper-plate', 4, 'top', 2),
        port('t-a', 'iron-plate', 2, 'top', 9), port('t-b', 'copper-plate', 2, 'bottom', 9),
        port('row', 'iron-plate', 4, 'left', 6)
      ],
      outputs: [port('row-out', 'iron-plate', 4, 'right', 6)]
    })
  });

  // 13. BeltRoutingRule on a composed factory: the corridors between blocks.
  cases.push({ name: 'synth:compact-corridors', bp: corridorSketch() });
  cases.push({ name: 'synth:compact-throughput', bp: throughputSketch() });

  return cases;
}

const blockPort = (id: string, resourceId: string, tx: number, ty: number, side: CardinalDir, direction: 'in' | 'out', ratePerSecond: number): BlockPort =>
  ({ id, side, tx, ty, direction, resourceId, kind: 'item', ratePerSecond, capacity: 15 });

/**
 * A composed factory with two empty blocks and routed corridors: one over capacity, one that breaks off, one whose
 * target has no conveyor and one that runs into a corridor of another item.
 */
function corridorSketch(): CompactBlueprint {
  const entities: PlacedEntity[] = [];
  const add = (entity: Omit<PlacedEntity, 'id'>) => entities.push({ id: entities.length + 1, ...entity });
  for (let tx = 2; tx <= 9; tx++) add({ prototypeId: 'transport-belt', tx, ty: 1, dir: 'E' });
  add({ prototypeId: 'transport-belt', tx: 5, ty: 0, dir: 'S' });
  for (const tx of [2, 3, 4, 6, 7, 8, 9]) add({ prototypeId: 'transport-belt', tx, ty: 4, dir: 'E' });
  add({ prototypeId: 'splitter', tx: 3, ty: 6, dir: 'E' });
  for (const tx of [2, 4, 5]) add({ prototypeId: 'transport-belt', tx, ty: 6, dir: 'E' });
  add({ prototypeId: 'underground-belt', tx: 5, ty: 7, dir: 'E', undergroundType: 'input' });
  add({ prototypeId: 'underground-belt', tx: 8, ty: 7, dir: 'E', undergroundType: 'output' });
  add({ prototypeId: 'transport-belt', tx: 9, ty: 7, dir: 'E' });
  const ports = [
    blockPort('a-iron', 'iron-plate', 2, 1, 'E', 'out', 20), blockPort('b-iron', 'iron-plate', 9, 1, 'W', 'in', 20),
    blockPort('a-copper', 'copper-plate', 2, 4, 'E', 'out', 5), blockPort('b-copper', 'copper-plate', 9, 4, 'W', 'in', 5),
    blockPort('a-gear', 'iron-gear-wheel', 2, 6, 'E', 'out', 4), blockPort('b-gear', 'iron-gear-wheel', 9, 6, 'W', 'in', 4),
    blockPort('a-steel', 'steel-plate', 2, 7, 'E', 'out', 2), blockPort('b-steel', 'steel-plate', 9, 7, 'W', 'in', 2),
    blockPort('a-cable', 'copper-cable', 5, 0, 'S', 'out', 3)
  ];
  const [aIron, bIron, aCopper, bCopper, aGear, bGear, aSteel, bSteel, aCable] = ports;
  const block = (id: string, tx: number, own: BlockPort[]) => ({
    id, tx, ty: 0, width: 2, height: 8, firstEntityId: 1, entityCount: 0, ports: own, production: []
  });
  return {
    id: 'synth-compact-corridors',
    label: 'corridors',
    width: 12,
    height: 8,
    entities,
    inputs: [],
    outputs: [],
    ports: [],
    composition: {
      blocks: [block('a', 0, [aIron!, aCopper!, aGear!, aSteel!, aCable!]), block('b', 10, [bIron!, bCopper!, bGear!, bSteel!])],
      beltFlows: [
        { source: aIron!, target: bIron!, rate: 20 },
        { source: aCopper!, target: bCopper!, rate: 5 },
        { source: aGear!, target: bGear!, rate: 4 },
        { source: aSteel!, target: bSteel!, rate: 2 },
        { source: aCable!, target: bIron!, rate: 3 },
        { source: aCopper!, target: { ...bCopper!, ty: 5 }, rate: 1 }
      ],
      fluidGroups: []
    }
  };
}

/** One corridor over the belt's capacity, with a splitter that doubles it for a stretch and a stamp-owned belt. */
function throughputSketch(): CompactBlueprint {
  const entities: PlacedEntity[] = [];
  const add = (entity: Omit<PlacedEntity, 'id'>) => entities.push({ id: entities.length + 1, ...entity });
  add({ prototypeId: 'transport-belt', tx: 0, ty: 1, dir: 'E' });
  for (const tx of [2, 3, 5, 6, 7, 8, 9]) add({ prototypeId: 'transport-belt', tx, ty: 1, dir: 'E' });
  add({ prototypeId: 'splitter', tx: 4, ty: 1, dir: 'E' });
  add({ prototypeId: 'transport-belt', tx: 5, ty: 2, dir: 'E' });
  add({ prototypeId: 'fast-transport-belt', tx: 6, ty: 2, dir: 'N' });
  const source = blockPort('a-iron', 'iron-plate', 2, 1, 'E', 'out', 22.5);
  const target = blockPort('b-iron', 'iron-plate', 9, 1, 'W', 'in', 22.5);
  return {
    id: 'synth-compact-throughput', label: 'throughput', width: 12, height: 4, entities, inputs: [], outputs: [], ports: [],
    composition: {
      blocks: [
        { id: 'a', tx: 0, ty: 0, width: 2, height: 4, firstEntityId: 1, entityCount: 1, ports: [source], production: [] },
        { id: 'b', tx: 10, ty: 0, width: 2, height: 4, firstEntityId: 2, entityCount: 0, ports: [target], production: [] }
      ],
      beltFlows: [{ source, target, rate: 22.5 }],
      fluidGroups: []
    }
  };
}

/**
 * `utility-science-pack` 1/s, compact factory, without the limiters behind the splitters in front of its block: as
 * composed without them, `WarmupTimeRule` rejects it (tests/invariants/warmup-time.test.ts).
 */
export async function buildWarmupCases(catalog: IGameDataCatalog): Promise<SyntheticCase[]> {
  const intent: ProductionIntent = {
    layoutMode: 'compact-factory', targets: [{ itemId: 'utility-science-pack', ratePerSecond: 1 }],
    options: {
      gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
      modulePreset: 'beaconed-t3', beaconDensity: 'auto', optimizationProfile: 'compact'
    }
  };
  const { artifact } = await new EngineOrchestrator().run(intent, catalog);
  const bp = artifact.blocks[0]!.spatial;
  return [
    { name: 'synth:warmup-with-split-limiters', bp },
    { name: 'synth:warmup-without-split-limiters', bp: withoutSplitLimiters(bp, catalog) }
  ];
}

function withoutSplitLimiters(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): SpatialBlueprintIR {
  const { nodes, edges } = buildLaneNetwork(bp, catalog);
  const out = new Map<LaneNode, LaneEdge[]>();
  for (const edge of edges) (out.get(edge.from) ?? out.set(edge.from, []).get(edge.from)!).push(edge);
  const limited = detectBeltRateLimits(bp.entities, bp.wires);
  const gated = new Set<number>();
  for (const splitter of nodes.filter(({ kind, entity }) => kind === 'splitter' && !entity.splitterOutputPriority && !entity.splitterFilterItemId)) {
    for (const edge of out.get(splitter) ?? []) {
      let node: LaneNode | undefined = edge.to;
      for (let step = 0; step < 3 && node && node.kind !== 'splitter'; step++) {
        if (limited.has(node.entity.id)) gated.add(node.entity.id);
        const next: LaneEdge[] = out.get(node) ?? [];
        node = next.length === 1 ? next[0]!.to : undefined;
      }
    }
  }
  const wires = bp.wires ?? [];
  const combinators = new Set(wires.flatMap(([a, , b]) => (gated.has(a) ? [b] : gated.has(b) ? [a] : [])));
  for (const [a, , b] of wires) if (combinators.has(a) && !gated.has(b)) combinators.add(b);
  return {
    ...bp,
    entities: bp.entities.filter(({ id }) => !combinators.has(id))
      .map((entity) => (gated.has(entity.id) ? { ...entity, controlBehavior: undefined } : entity)),
    wires: wires.filter(([a, , b]) => !combinators.has(a) && !combinators.has(b))
  };
}

/**
 * `ThroughputValidationRule` beyond what the cases above reach (tests/invariants/throughput.test.ts): a beaconed
 * machine with its beacon in place, shifted off it and with a slower arm; a plan whose input port has no conveyor;
 * one and two pumps over their capacity; pipe segments over the limit along both axes and one split by a pump; and
 * a composed factory whose block plans production behind a port with no conveyor.
 */
export function buildThroughputCases(catalog: IGameDataCatalog): SyntheticCase[] {
  const entity = (id: number, prototypeId: string, tx: number, ty: number, dir: CardinalDir = 'N'): PlacedEntity =>
    ({ id, prototypeId, tx, ty, dir });
  const plain = (id: string, width: number, height: number, entities: PlacedEntity[], inputs: PortSpec[] = [],
    outputs: PortSpec[] = []): SpatialBlueprintIR => ({ id, label: id, width, height, entities, inputs, outputs });
  const cases: SyntheticCase[] = [];

  const recipeId = 'iron-gear-wheel';
  const machine = catalog.getEntity('assembling-machine-3');
  const loadout = productionLoadout(catalog, machine, catalog.getRecipe(recipeId), 'beaconed-t3');
  const beacon = catalog.getEntity('beacon');
  const belt = 'fast-transport-belt';
  const beaconed = (id: string, change: (entities: PlacedEntity[]) => PlacedEntity[] = (entities) => entities) => {
    const entities: PlacedEntity[] = [
      { ...entity(1, machine.id, 0, 2), recipeId, items: loadout.items },
      { ...entity(2, beacon.id, 1, 7), items: beaconItems(catalog, beacon) },
      ...[0, 1].flatMap((x) => [
        entity(3 + 4 * x, belt, x, 0, 'E'), entity(4 + 4 * x, 'bulk-inserter', x, 1),
        entity(5 + 4 * x, 'bulk-inserter', x, 5), entity(6 + 4 * x, belt, x, 6, 'E')
      ]),
      entity(11, belt, 2, 6, 'E'), entity(12, belt, 3, 6, 'E')
    ];
    const bp = plain(id, 4, 10, change(entities), [port('iron-plate', 'iron-plate', 8, 'left', 0)],
      [port(recipeId, recipeId, 5.6, 'right', 6)]);
    bp.production = [{
      id: recipeId, recipeId, machineId: machine.id, exactMachineCount: 5.6 / 6.65, ceilMachineCount: 1,
      beaconCount: loadout.beaconCount, inputs: [{ itemId: 'iron-plate', ratePerSec: 8, isFluid: false }],
      outputs: [{ itemId: recipeId, ratePerSec: 5.6, isFluid: false }]
    }];
    return bp;
  };
  cases.push({ name: 'synth:throughput-beacons', bp: beaconed('synth-throughput-beacons') });
  cases.push({
    name: 'synth:throughput-beacon-shifted',
    bp: beaconed('synth-throughput-beacon-shifted', (entities) => entities.map((e) => e.id === 2 ? { ...e, ty: 8 } : e))
  });
  cases.push({
    name: 'synth:throughput-slow-arm',
    bp: beaconed('synth-throughput-slow-arm', (entities) => entities.map((e) => e.id === 4 ? { ...e, prototypeId: 'fast-inserter' } : e))
  });
  cases.push({
    name: 'synth:throughput-belt-port',
    bp: beaconed('synth-throughput-belt-port', (entities) => entities.filter((e) => e.ty !== 0))
  });

  const water = (rate: number, side: PortSpec['side']) => port('water', 'water', rate, side, 0, true);
  cases.push({
    name: 'synth:throughput-pump',
    bp: plain('synth-throughput-pump', 4, 1, [entity(1, 'pipe', 0, 0), entity(2, 'pump', 1, 0, 'E'), entity(3, 'pipe', 3, 0)],
      [water(1201, 'left')], [water(1201, 'right')])
  });
  cases.push({
    name: 'synth:throughput-pumps-parallel',
    bp: plain('synth-throughput-pumps-parallel', 4, 2, [
      entity(1, 'pipe', 0, 0), entity(2, 'pump', 1, 0, 'E'), entity(3, 'pipe', 3, 0),
      entity(4, 'pipe', 0, 1), entity(5, 'pump', 1, 1, 'E'), entity(6, 'pipe', 3, 1)
    ], [water(2401, 'left')], [water(2401, 'right')])
  });
  for (const dir of ['E', 'S'] as const) {
    const pipes = Array.from({ length: 321 }, (_, i) => entity(i + 1, 'pipe', dir === 'E' ? i : 0, dir === 'S' ? i : 0));
    const [width, height] = dir === 'E' ? [321, 1] : [1, 321];
    cases.push({ name: `synth:throughput-pipe-segment-${dir}`, bp: plain(`synth-pipe-segment-${dir}`, width, height, pipes) });
    const pump = { ...pipes[160]!, prototypeId: 'pump', dir };
    cases.push({
      name: `synth:throughput-pipe-segment-pump-${dir}`,
      bp: plain(`synth-pipe-segment-pump-${dir}`, width, height, [...pipes.slice(0, 160), pump, ...pipes.slice(162)])
    });
  }

  const compact = throughputSketch();
  cases.push({
    name: 'synth:throughput-compact-belt-port',
    bp: {
      ...compact,
      id: 'synth-throughput-compact-belt-port',
      composition: {
        ...compact.composition,
        blocks: compact.composition.blocks.map((block) => block.id !== 'b' ? block : {
          ...block,
          production: [{
            id: recipeId, recipeId, machineId: 'assembling-machine-2', exactMachineCount: 1, ceilMachineCount: 1,
            inputs: [{ itemId: 'iron-plate', ratePerSec: 2, isFluid: false }],
            outputs: [{ itemId: recipeId, ratePerSec: 1, isFluid: false }]
          }]
        })
      }
    } as CompactBlueprint
  });
  return cases;
}
