/** Texts of the diagnostics of the kernel's rules, shared by the TypeScript rules and the decoder of the validator kernel. */

const fixed = (value: number) => value.toFixed(3);

/** Lane 0 is the right lane, lane 1 the left one. */
export const laneMixMessage = (lane: number, items: readonly string[]) =>
  `${lane ? 'Left' : 'Right'} lane carries ${items.join(' and ')}`;

export const laneOverloadMessage = (lane: number, total: number, items: readonly string[], limit: number) =>
  `${lane ? 'Left' : 'Right'} lane carries ${fixed(total)} items/s of ${items.join(', ')} (lane limit ${limit})`;

export const laneBusyDropMessage = (armId: number, rate: number, upstream: number, laneLimit: number, limit: number) =>
  `Inserter #${armId} drops ${fixed(rate)} items/s onto a lane that already carries ${fixed(upstream)} of ${laneLimit}: it keeps up to ${fixed(limit)}`;

export const laneWrongOutputMessage = (portId: string, portItemId: string, rate: number, itemId: string, lane: number) =>
  `Output port ${portId} for ${portItemId} receives ${fixed(rate)} ${itemId}/s on its ${lane ? 'left' : 'right'} lane`;

export const laneOutputShortfallMessage = (actual: number, planned: number, itemId: string) =>
  `Output ports deliver ${fixed(actual)} of ${fixed(planned)} ${itemId}/s`;

export const laneStarvationMessage = (machineId: number, received: number, expected: number, itemId: string) =>
  `Machine #${machineId} receives ${fixed(received)} of ${fixed(expected)} ${itemId}/s its lanes should deliver`;

export const laneUnmodeledMessage = 'Side-loading onto an underground belt or splitter is not modelled per lane';
export const laneCycleMessage = 'A belt loop is excluded from lane simulation';

/** Steps of the legacy iteration and of the reworked iteration that decides where it does not converge. */
export const legacySteadyStateSteps = 80;
export const fallbackSteadyStateSteps = 60;

export const steadyOutputShortfallMessage = (itemId: string, actual: number, plan: number) =>
  `Steady-state output ${itemId} delivers ${fixed(actual)} of ${fixed(plan)}/s under real machine ceilings`;

export const steadyRecipeShortfallMessage = (recipeId: string, actual: number, plan: number) =>
  `Steady-state ${recipeId} produces ${fixed(actual)} of ${fixed(plan)}/s under real machine ceilings`;

export const legacyUnconvergedMessage = (lastDelta: number) =>
  `Steady-state iteration did not converge in ${legacySteadyStateSteps} steps (last machine utilization change ${lastDelta.toFixed(4)})`;

export const fallbackShortfallMessage = (shortfalls: ReadonlyArray<{ id: string; actual: number; plan: number }>) =>
  `The first steady-state iteration did not converge; the second finds ${
    shortfalls.map(({ id, actual, plan }) => `${id} ${fixed(actual)} of ${fixed(plan)}/s`).join(', ')}`;

export const fallbackUnconvergedMessage =
  `Steady-state iteration did not converge (first: ${legacySteadyStateSteps} steps; second: ${fallbackSteadyStateSteps} steps)`;

/** Texts of `BeltRoutingRule` (the belt network, splitter traces and the corridors of a composed factory). */
export const undergroundUntypedMessage = 'Underground belt needs an input or output type';
export const undergroundNoOutputMessage = 'Underground belt input has no matching output within reach';
export const undergroundNoInputMessage = 'Underground belt output has no matching input';
export const splitterMixMessage = 'Splitter cannot mix multiple ingredient streams';
export const junctionMixMessage = 'Ingredient belts may share a path only after a two-input T junction';
export const productMixMessage = 'Product and ingredient belts share a transport path';

export const corridorMixMessage = (existing: string, resource: string) => `Corridor mixes ${existing} with ${resource}`;

export const compactPortMessage = (resource: string, portId: string) => `Missing ${resource} conveyor at ${portId}`;

export const compactDisconnectedMessage = (resource: string, sourceId: string, targetId: string) =>
  `No ${resource} belt from ${sourceId} to ${targetId}`;

const sideNames = { N: 'top', E: 'right', S: 'bottom', W: 'left' } as const;

/** An outside port whose belt runs against it: an input that faces out, or an output that does not. */
export const beltPortDirectionMessage = (output: boolean, portId: string, itemId: string, side: keyof typeof sideNames, dir: string) =>
  `${output ? 'Output' : 'Input'} port ${portId} for ${itemId} is on the ${sideNames[side]} side, but its belt runs ${dir}`;

export const compactThroughputMessage = (resource: string, total: number, expected: number) =>
  `The ${resource} corridor carries ${fixed(total)} of ${fixed(expected)} items/s`;

/** Text of `WarmupTimeRule`: a splitter branch that fills its belts for longer than the limit. */
export const warmupSlowMessage = (tx: number, ty: number, excess: number, itemId: string, share: number, capacity: number,
  seconds: number, limitSec: number) =>
  `Splitter branch at (${tx}, ${ty}) takes ${fixed(excess)} ${itemId}/s more than in the steady state (${
    (100 * share).toFixed(1)} % of what the others get) until ${Math.round(capacity)} items fill its belts: ${
    Math.round(seconds)} s of game time (limit ${limitSec} s)`;

/** Texts of `ThroughputValidationRule` and of its fluid capacity check (`fluidCapacity.ts`). */
export const beaconCoverageMessage = (machineId: number, beacons: number, required: number) =>
  `Machine #${machineId} gets ${beacons} of ${required} required beacons`;

export const productionShortfallMessage = (recipeId: string, actual: number, rate: number, itemId: string) =>
  `${recipeId}: placed machines can produce ${fixed(actual)} of ${fixed(rate)} ${itemId}/s`;

export const beltPortMessage = (portId: string, itemId: string) => `Solid port ${portId} for ${itemId} has no conveyor`;

export const inserterDropEmptyMessage = (inserterId: number, recipeId: string) =>
  `Inserter #${inserterId} unloads ${recipeId} onto an empty tile`;

export const inserterThroughputMessage = (machineId: number, role: 'input' | 'output', total: number, needed: number) =>
  `Machine #${machineId} ${role} arms can move ${fixed(total)} of ${fixed(needed)} items/s`;

export const localSupplyMessage = (itemId: string, total: number, needed: number) =>
  `Local ${itemId} supply can deliver ${fixed(total)} of ${fixed(needed)} items/s`;

/** `limit` is the one shown: a lane's when a lane is over it, the belt's otherwise. */
export const beltOverloadMessage = (overLane: boolean, carried: number, limit: number) =>
  `Belt ${overLane ? 'lane' : 'row'} carries ${fixed(carried)} items/s (limit ${limit})`;

export const pipeSegmentMessage = (width: number, height: number, limit: number) =>
  `Fluid segment spans ${width} × ${height} tiles (limit ${limit} × ${limit})`;

export const pumpLimitMessage = (pumpId: number, itemId: string, capacity: number, shortfall: number) =>
  `Pump #${pumpId} limits ${itemId} flow to ${capacity}/s; network needs another ${fixed(shortfall)}/s`;
