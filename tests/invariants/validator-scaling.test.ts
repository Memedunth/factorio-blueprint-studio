import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { createStampValidation, PowerCoverageRule, rowLibrary } from '@fbs/engine';
import type { PlacedEntity, PortSpec, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { validationDomains } from '../../packages/engine/src/assemblers/compactBlueprint';
import { getEntityFootprint } from '../../packages/engine/src/grid/tileGrid';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { scenarioById } from '../../tools/row-composer/src/problem';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

/**
 * Accelerated checks against direct ones: the Rust kernel splits a stack into domains, beacons and flow networks, while
 * the TypeScript rules stayed direct. On sound and randomly damaged stacks both give the same issues in the same order.
 */
const catalog = new VanillaCatalog();
const direct = createStampValidation();
const wasm = loadValidatorsModule();

function random(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor(state / 2147483648 * limit);
  };
}

function stack(id: string, copies: number): SpatialBlueprintIR {
  const unit = workshopUnits(rowLibrary).find((candidate) => candidate.id === id)!;
  return assembleWorkshops(Array.from({ length: copies }, () => unit), scenarioById(unit.source.entry.id).intent, catalog,
    rowLibrary.prototypes, true).blueprint;
}

const directions = ['N', 'E', 'S', 'W'] as const;

/** Several defects per blueprint: entities missing, reversed, shifted and slowed down, a different port rate. */
function damaged(bp: SpatialBlueprintIR, seed: number): SpatialBlueprintIR {
  const pick = random(seed);
  const entities: Array<PlacedEntity | undefined> = [...bp.entities];
  for (let left = 1 + pick(12); left > 0; left--) {
    const at = pick(entities.length);
    const entity = entities[at];
    if (!entity) continue;
    const { category } = catalog.getEntity(entity.prototypeId);
    switch (pick(5)) {
      case 0: entities[at] = undefined; break;
      case 1: entities[at] = { ...entity, dir: directions[pick(4)]! }; break;
      case 2: entities[at] = { ...entity, tx: entity.tx + pick(3) - 1, ty: Math.max(0, entity.ty + pick(3) - 1) }; break;
      case 3:
        if (entity.undergroundType) entities[at] = { ...entity, undergroundType: entity.undergroundType === 'input' ? 'output' : 'input' };
        break;
      default:
        if (category === 'inserter') entities[at] = { ...entity, prototypeId: 'burner-inserter' };
        else if (entity.prototypeId === 'fast-transport-belt') entities[at] = { ...entity, prototypeId: 'transport-belt' };
    }
  }
  const scale = [1, 1, 1.5, 0.5][pick(4)]!;
  const rated = (ports: readonly PortSpec[]) => ports.map((port) => ({ ...port, ratePerSec: port.ratePerSec * scale }));
  return { ...bp, entities: entities.filter((entity) => entity !== undefined), inputs: rated(bp.inputs) };
}

const count = (into: Map<string, number>, issues: readonly ValidationIssue[]) => {
  for (const { code } of issues) into.set(code, (into.get(code) ?? 0) + 1);
};

describe('checks of large stacks', () => {
  it.skipIf(!wasm).each(['chemical-pack-red-compact', 'production-pack-red-compact', 'pu2-red-compact-d1'])('%s: the kernel and the direct rules give the same issues', (id) => {
    const kernel = createStampValidation(createWasmValidatorKernel(wasm!));
    const whole = stack(id, 6);
    expect(validationDomains(whole).length).toBeGreaterThanOrEqual(6);
    expect(kernel.run(whole, catalog)).toEqual(direct.run(whole, catalog));
    const found = new Map<string, number>();
    for (let seed = 1; seed <= 25; seed++) {
      const bp = damaged(whole, seed);
      const expected = direct.run(bp, catalog);
      count(found, expected);
      expect(kernel.run(bp, catalog), `seed ${seed}`).toEqual(expected);
    }
    for (const code of ['LANE_STARVATION', 'THROUGHPUT_INSERTER', 'UNDERGROUND_BELT_PAIR']) expect(found.get(code) ?? 0, code).toBeGreaterThan(0);
  });
});

/** A snake belt: goods join from the sides, machines of two passes take part of them, and a splitter divides the end. */
function snake(seed: number): SpatialBlueprintIR {
  const pick = random(seed);
  const oneOf = <T>(list: readonly T[]) => list[pick(list.length)]!;
  const items = ['iron-plate', 'copper-cable', 'copper-plate', 'iron-gear-wheel'].slice(0, 2 + pick(3));
  const recipes = ['electronic-circuit', 'iron-gear-wheel', 'copper-cable', 'transport-belt'];
  const turn = 12 + pick(16);
  const belt = oneOf(['transport-belt', 'transport-belt', 'fast-transport-belt']);
  const entities: PlacedEntity[] = [];
  const add = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir'], rest: Partial<PlacedEntity> = {}) =>
    entities.push({ id: entities.length + 1, prototypeId, tx, ty, dir, ...rest });
  const port = (id: string, side: PortSpec['side'], offsetTile: number, itemId: string): PortSpec =>
    ({ id, itemId, side, offsetTile, ratePerSec: oneOf([1, 3, 7, 7.5, 11, 15]), laneCount: 1, isFluid: false });
  const filter = (): Partial<PlacedEntity> => pick(4) === 0 ? {}
    : { splitterOutputPriority: oneOf(['left', 'right'] as const), ...(pick(4) > 0 && { splitterFilterItemId: oneOf(items) }) };

  const inputs = [port('in', 'left', 1, oneOf(items))];
  const branch = pick(3) > 0 ? 4 + pick(turn - 9) : undefined;
  for (let x = 0; x < turn; x++) if (x !== branch) add(belt, x, 1, 'E');
  if (branch !== undefined) {
    add('splitter', branch, 0, 'E', filter());
    add(belt, branch + 1, 0, 'E');
    add(belt, branch + 2, 0, 'S');
  }
  for (let x = 1 + pick(3); x < turn; x += 2 + pick(8)) {
    if (branch !== undefined && x >= branch && x <= branch + 2) continue;
    add(belt, x, 0, 'S');
    inputs.push(port(`side-${x}`, 'top', x, oneOf(items)));
  }
  for (let y = 1; y < 7; y++) add(belt, turn, y, 'S');
  for (let x = turn; x > 0; x--) add(belt, x, 7, 'W');
  for (let y = 7; y < 9; y++) add(belt, 0, y, 'S');
  add('splitter', 0, 9, 'S', filter());
  add(belt, 0, 10, 'S');
  add(belt, 1, 10, 'S');
  for (let x = 1; x + 3 < turn; x += 3) {
    if (pick(3) === 0) continue;
    add('assembling-machine-2', x, 3, 'N', { recipeId: oneOf(recipes) });
    if (pick(4) > 0) add(oneOf(['inserter', 'fast-inserter']), x, 2, 'N');
    if (pick(2) > 0) add('fast-inserter', x + 1, 6, 'S');
    if (pick(3) === 0) add('inserter', x + 2, 6, 'N');
  }
  const outputs = [0, 1].map((x) => port(`out-${x}`, 'bottom', x, oneOf(items)));
  return { id: 'snake', label: 'snake', width: turn + 1, height: 11, entities, inputs, outputs };
}

/** Two raw materials on one lane `tiles` long; a filter at the end splits them into two outputs. */
function mixedLane(tiles: number): SpatialBlueprintIR {
  const entities: PlacedEntity[] = [];
  const add = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir'], rest: Partial<PlacedEntity> = {}) =>
    entities.push({ id: entities.length + 1, prototypeId, tx, ty, dir, ...rest });
  for (let y = 0; y < tiles; y++) add('transport-belt', 1, y, 'S');
  add('transport-belt', 0, 2, 'E');
  add('transport-belt', 0, 3, 'E');
  add('splitter', 1, tiles, 'S', { splitterOutputPriority: 'left', splitterFilterItemId: 'iron-plate' });
  add('transport-belt', 1, tiles + 1, 'S');
  add('transport-belt', 2, tiles + 1, 'S');
  const port = (itemId: string, side: PortSpec['side'], offsetTile: number): PortSpec =>
    ({ id: `${side}-${itemId}`, itemId, side, offsetTile, ratePerSec: 1, laneCount: 1, isFluid: false });
  return {
    id: 'lane', label: 'lane', width: 3, height: tiles + 2, entities,
    inputs: [port('iron-plate', 'left', 2), port('copper-plate', 'left', 3)],
    outputs: [port('iron-plate', 'bottom', 2), port('copper-plate', 'bottom', 1)]
  };
}

describe('mixed belts', () => {
  // Tiles shared by several inputs and different sets of goods on the lanes of one node: state left over from a neighbour
// changes the answer.
  it.skipIf(!wasm)('snakes with several inputs: the kernel and the direct rules give the same issues', () => {
    const kernel = createStampValidation(createWasmValidatorKernel(wasm!));
    const found = new Map<string, number>();
    for (let seed = 1; seed <= 400; seed++) {
      const bp = snake(seed);
      const expected = direct.run(bp, catalog);
      count(found, expected);
      expect(kernel.run(bp, catalog), `seed ${seed}`).toEqual(expected);
    }
    for (const code of ['LANE_MIX', 'LANE_OVERLOAD', 'THROUGHPUT_BELT']) expect(found.get(code) ?? 0, code).toBeGreaterThan(50);
  });

  it.skipIf(!wasm)('a lane of 20 000 tiles does not overflow the WASM call stack', () => {
    const kernel = createStampValidation(createWasmValidatorKernel(wasm!));
    const codes = (bp: SpatialBlueprintIR) => kernel.run(bp, catalog).map(({ code }) => code);
    const lane = mixedLane(20_000);
    expect(codes(lane)).toEqual(codes(mixedLane(20)));
    expect(codes(lane)).not.toContain('LANE_MIX');
    const unfiltered = lane.entities.map((entity) => entity.prototypeId === 'splitter' ? { ...entity, splitterFilterItemId: undefined } : entity);
    expect(codes({ ...lane, entities: unfiltered })).toContain('LANE_MIX');
  });
});

/** Poles connected to the first one by reach, by full enumeration. */
function connectedByReach(poles: readonly PlacedEntity[]): Set<number> {
  const at = poles.map((pole) => {
    const prototype = catalog.getEntity(pole.prototypeId);
    const { width, height } = getEntityFootprint(prototype, pole.dir);
    return { id: pole.id, x: pole.tx + width / 2, y: pole.ty + height / 2, reach: prototype.wireReach! };
  });
  const connected = new Set([at[0]!.id]);
  const queue = [at[0]!];
  for (const a of queue) {
    for (const b of at) {
      if (connected.has(b.id) || (a.x - b.x) ** 2 + (a.y - b.y) ** 2 > Math.min(a.reach, b.reach) ** 2) continue;
      connected.add(b.id);
      queue.push(b);
    }
  }
  return connected;
}

describe('pole network without copper wires', () => {
  it('the cell grid finds the same network as full enumeration', () => {
    const rule = new PowerCoverageRule();
    const prototypes = ['medium-electric-pole', 'small-electric-pole', 'big-electric-pole', 'substation'];
    const seen = { whole: 0, split: 0 };
    for (let seed = 1; seed <= 300; seed++) {
      const pick = random(seed);
      const side = 10 + pick(120);
      const kinds = 1 + pick(prototypes.length);
      const taken = new Set<string>();
      const entities: PlacedEntity[] = [];
      for (let left = 1 + pick(60); left > 0; left--) {
        const [tx, ty] = [pick(side) * 2, pick(side) * 2];
        if (taken.has(`${tx},${ty}`)) continue;
        taken.add(`${tx},${ty}`);
        entities.push({ id: entities.length + 1, prototypeId: prototypes[pick(kinds)]!, tx, ty, dir: 'N' });
      }
      const bp: SpatialBlueprintIR = { id: 'poles', label: 'poles', width: 2 * side + 2, height: 2 * side + 2, entities, inputs: [], outputs: [] };
      const connected = connectedByReach(entities);
      const apart = entities.filter(({ id }) => !connected.has(id)).map(({ id }) => id);
      const issues = rule.validate(bp, catalog);
      expect(issues.map(({ code, entityIds }) => [code, entityIds]), `seed ${seed}`)
        .toEqual(apart.length ? [['POWER_NETWORK_DISCONNECTED', apart]] : []);
      seen[apart.length ? 'split' : 'whole']++;
    }
    expect(Math.min(seen.whole, seen.split)).toBeGreaterThan(20);
  });
});
