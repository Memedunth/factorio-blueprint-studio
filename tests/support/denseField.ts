import { expect } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import type { PlacedEntity } from '@fbs/ir';
import {
  BlueprintCodec, RailSignallingRule, createRailwayValidation, planAndBuildDense, stationPorts, type CityBlockBuildRequest, type BuiltBlockField, type CityBlockNetwork, type DenseBuild, type StationModule, type WiredBlueprint
} from '@fbs/engine';
import { getEntityFootprint } from '../../packages/engine/src/grid/tileGrid.js';
import { getRailBlockedTiles } from '../../packages/engine/src/railway/geometry.js';
import { PHYSICS } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';

/** Dense fields for the tests: the requests, the measured limits, how a field looks in numbers and what every field has to hold. */
export const catalog = new VanillaCatalog();
export const codec = new BlueprintCodec();
export const stackSizes = Object.fromEntries(vanillaDataset.items.map(({ id, stackSize }) => [id, stackSize]));
export const ownBlocks = ['iron-plate', 'copper-plate', 'steel-plate', 'stone-brick', 'electronic-circuit', 'advanced-circuit', 'processing-unit', 'plastic-bar', 'sulfur',
  'low-density-structure'];

export type Targets = Readonly<Record<string, number>>;
export const denseRequest = (targets: Targets): CityBlockBuildRequest => ({
  targets: Object.entries(targets).map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), cell: { drive: 'right', pitch: 100 }, stackSizes, physics: PHYSICS, policy: { ownBlocks },
  options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book', suppliedItems: [] }
});

/**
 * The only place with measured limits of dense fields, one target of 1/s each. Every limit is the value of 2026-12-25 without any room;
 * `before` is the area of the field that gave every stop for the outside a block of its own. A change that makes one of them worse has to
 * be looked at in a picture first (`tools/ingame-verify`), one that makes them better lowers them here.
 * Military science, 2026-12-27: area 45 108 -> 44 100, least coverage 0.048 -> 0.056, off the middle 0.039 -> 0.005, but the median
 * coverage 0.076 -> 0.067: the yard of three stops moved below the largest of the single workshops. Chemical science: area 68 460 -> 66 780.
 * 2026-12-28: a median is the mean of the two in the middle, which was the upper one of them (logistic 0.123 -> 0.095, military 0.067 -> 0.066,
 * chemical 0.117 -> 0.109 on the same fields). Logistic science got a workshop with its first machines in line with the row: share of
 * undergrounds 0.038 -> 0.028, off the middle 0.02 -> 0.033 by the new median. `before` measured again: 160 000 -> 200 000, 250 000 -> 300 000.
 */
export const FIELD_LIMITS = {
  'logistic-science-pack': { workshops: 4, turned: 2, blocks: 2, before: 200_000, area: 24_992, leastCoverage: 0.066, coverage: 0.095, hole: 34, off: 0.033, buried: 0.028 },
  'military-science-pack': { workshops: 7, turned: 3, blocks: 4, before: 300_000, area: 44_100, leastCoverage: 0.056, coverage: 0.066, hole: 36, off: 0.004, buried: 0.013 },
  'chemical-science-pack': { workshops: 9, turned: 3, blocks: 6, before: 360_000, area: 66_780, leastCoverage: 0.08, coverage: 0.109, hole: 38, off: 0.039, buried: 0.029 }
} as const;
/** The same for the belts of workshops laid out for a dense field (`railway-tidy-modules.test.ts`), measured 2026-12-27; `bottom`: the lowest row with a building. */
export const TIDY_LIMITS = {
  smelter: { undergrounds: 4, bends: 10, bottom: 27 },
  circuits: { undergrounds: 0, bends: 5, bottom: 24 },
  engines: { undergrounds: 12, bends: 19, bottom: 30 },
  sulfur: { undergrounds: 2, bends: 5, bottom: 38 },
  /** Below its stops beside a second workshop, in a block of 102x68: 20 undergrounds, 30 bends and row 27 with the first three placements only. */
  logistics: { undergrounds: 14, bends: 28, bottom: 23 }
} as const;
export type LimitedField = keyof typeof FIELD_LIMITS;
/** Of the old field, at most: the rule for requests of one per second. */
export const LARGEST_SHARE = 0.27;

const known = new Map<LimitedField, Promise<DenseBuild>>();
/** The field of one of these requests, built once in every test file. */
export function limitedField(item: LimitedField): Promise<DenseBuild> {
  if (!known.has(item)) known.set(item, planAndBuildDense(catalog, denseRequest({ [item]: 1 })));
  return known.get(item)!;
}

/** The mean of the two in the middle where there is no single one: a field often has an even number of blocks. */
const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length / 2;
  return (sorted[Math.ceil(half) - 1]! + sorted[Math.floor(half)]!) / 2;
};
export const footprintOf = ({ prototypeId, dir }: PlacedEntity) => getEntityFootprint(catalog.getEntity(prototypeId), dir);
export const isMachine = ({ prototypeId }: PlacedEntity) => ['assembler', 'furnace', 'chemical-plant', 'oil-refinery'].includes(catalog.getEntity(prototypeId).category);

export const gridOf = ({ modules }: Pick<CityBlockNetwork, 'modules'>) => {
  const across = (pick: 'column' | 'row') => Math.max(...modules.map((module) => module[pick])) + 1;
  return { columns: across('column'), rows: across('row') };
};

/** Every block from the middle of one road to the middle of the next. */
export function lookOf(network: CityBlockNetwork) {
  const { blueprint: { width, height, entities, rails }, modules } = network;
  const { origin, cell: { options: { pitch, height: rows } } } = modules[0]!.module;
  const { columns, rows: lines } = gridOf(network);
  /** 1: rails, 2: anything else. */
  const taken = new Map<string, number>();
  for (const rail of rails!) {
    if (catalog.getRailway(rail.prototypeId)?.kind === 'signal') continue;
    for (const { tx, ty } of getRailBlockedTiles(rail, catalog)) taken.set(`${tx},${ty}`, 1);
  }
  for (const entity of entities) {
    const size = footprintOf(entity);
    for (let x = 0; x < size.width; x++) for (let y = 0; y < size.height; y++) taken.set(`${entity.tx + x},${entity.ty + y}`, 2);
  }
  const blocks = Array.from({ length: columns * lines }, (_, index) => {
    const [left, top] = [origin.tx + (index % columns) * pitch, origin.ty + Math.floor(index / columns) * rows];
    let [built, hole] = [0, 0];
    // Largest free square that ends on every tile.
    const square = new Uint16Array(pitch * rows);
    for (let y = 0; y < rows; y++) for (let x = 0; x < pitch; x++) {
      const at = y * pitch + x;
      const what = taken.get(`${left + x},${top + y}`);
      if (what === 2) built++;
      square[at] = what ? 0 : 1 + (x && y ? Math.min(square[at - 1]!, square[at - pitch]!, square[at - pitch - 1]!) : 0);
      hole = Math.max(hole, square[at]!);
    }
    const machines = entities.filter((entity) => isMachine(entity) && entity.tx >= left && entity.tx < left + pitch && entity.ty >= top && entity.ty < top + rows);
    const areas = machines.map((entity) => footprintOf(entity).width * footprintOf(entity).height);
    const area = areas.reduce((sum, own) => sum + own, 0);
    const centre = machines.reduce((sum, entity, at) => sum + (entity.tx + footprintOf(entity).width / 2 - left) * areas[at]!, 0) / area;
    return { machines: machines.length, coverage: built / (pitch * rows), hole, off: Math.abs(centre / pitch - 0.5) };
  });
  const isBelt = (kind: string) => ({ prototypeId }: PlacedEntity) => catalog.getEntity(prototypeId).category === kind;
  const buried = entities.filter(isBelt('underground-belt')).length;
  const belts = buried + entities.filter(isBelt('belt')).length + entities.filter(isBelt('splitter')).length;
  return {
    blocks: blocks.length, empty: blocks.filter(({ machines }) => !machines).length, area: width * height,
    leastCoverage: Math.min(...blocks.map(({ coverage }) => coverage)), coverage: median(blocks.map(({ coverage }) => coverage)),
    hole: Math.max(...blocks.map(({ hole }) => hole)), off: median(blocks.map(({ off }) => off)), buried: buried / belts
  };
}

/** No block without a workshop, and the field no larger and no emptier than measured. */
export function expectLook(item: LimitedField, network: CityBlockNetwork): void {
  const limit = FIELD_LIMITS[item];
  const look = lookOf(network);
  if (process.env.LOOK) console.log(item, look);
  const rounded = (value: number) => Math.round(1000 * value) / 1000;
  expect(look.empty).toBe(0);
  expect(look.blocks).toBeLessThanOrEqual(limit.blocks);
  expect(look.area).toBeLessThanOrEqual(limit.area);
  expect(look.area / limit.before).toBeLessThanOrEqual(LARGEST_SHARE);
  expect(rounded(look.leastCoverage)).toBeGreaterThanOrEqual(limit.leastCoverage);
  expect(rounded(look.coverage)).toBeGreaterThanOrEqual(limit.coverage);
  expect(look.hole).toBeLessThanOrEqual(limit.hole);
  expect(rounded(look.off)).toBeLessThanOrEqual(limit.off);
  expect(rounded(look.buried)).toBeLessThanOrEqual(limit.buried);
}

/** Small workshops two to a block, each pair with circuits of its own. */
export function expectPairs(item: LimitedField, { blueprint, modules }: CityBlockNetwork): void {
  const { workshops, turned } = FIELD_LIMITS[item];
  expect(modules).toHaveLength(workshops);
  expect(modules.filter((module) => module.turned).length).toBeGreaterThanOrEqual(turned);
  // At most one upper and one lower workshop in a block, and a lower one never alone.
  const places = modules.map(({ column, row, turned: isTurned }) => `${column},${row},${isTurned ? 'lower' : 'upper'}`);
  expect(new Set(places).size).toBe(places.length);
  for (const place of places) expect(places).toContain(place.replace('lower', 'upper'));
  const circuits = circuitOwners(blueprint, ownersOf({ blueprint, origin: modules[0]!.module.origin }, modules));
  expect(circuits.filter((names) => names.length !== 1)).toEqual([]);
  expect(new Set(circuits.flat().filter(Boolean))).toEqual(new Set(modules.map(({ id }) => id)));
}

/** Stops in the order of every train. */
export const schedulesOf = ({ balance }: CityBlockNetwork): string[][] => balance.flows.flatMap(({ trains, schedule, schedules }) => (
  Array.from({ length: trains }, (_, index) => (schedules?.[index] ?? schedule).map(({ station }) => station))));

/** The signals of a field without a complaint, and whether its trains are proven to go on for ever. */
export function signalling(blueprint: WiredBlueprint, ports: CityBlockNetwork['ports'], trainTiles: number, trains: readonly (readonly string[])[]) {
  let proven: boolean | undefined;
  const issues = new RailSignallingRule({
    ports, trainTiles, maxTrains: trains.length, stationTrains: { stations: stationPorts(catalog, blueprint), trains, onProof: (proof) => { proven = proof.proven; } }
  }).validate(blueprint, catalog);
  return { issues, proven };
}

/** No errors, no ring of trains, and every page of the book as it was after the codec. */
export function expectRuns({ network, issues }: Pick<DenseBuild, 'network' | 'issues'>): void {
  expect(issues.filter(({ severity }) => severity === 'error')).toEqual([]);
  const { blueprint, ports, modules, bookString } = network!;
  expect(createRailwayValidation().run(blueprint, catalog)).toEqual([]);
  expect(signalling(blueprint, ports, modules[0]!.module.cell.options.trainTiles, schedulesOf(network!))).toEqual({ issues: [], proven: true });
  const pages = codec.decodeBook(bookString).blueprint_book.blueprints;
  expect(pages).toHaveLength(network!.balance.trains + 1);
  for (const { blueprint: page } of pages) expect(codec.decode(codec.encode(codec.fromDto({ blueprint: page }, catalog), catalog))).toEqual({ blueprint: page });
}

/** The workshop of every entity of a field that belongs to one, by its place. */
export function ownersOf(
  { blueprint: { entities }, origin }: Pick<BuiltBlockField, 'blueprint' | 'origin'>, workshops: ReadonlyArray<{ readonly id: string; readonly module: StationModule; readonly column: number; readonly row: number }>
): Map<number, string> {
  const at = new Map(entities.map(({ id, prototypeId, tx, ty }) => [`${prototypeId}:${tx}:${ty}`, id]));
  const owners = new Map<number, string>();
  for (const { id, module: { blueprint, cell: { options: { pitch, height } } }, column, row } of workshops) for (const { prototypeId, tx, ty } of blueprint.entities) {
    const entity = at.get(`${prototypeId}:${tx + origin.tx + column * pitch}:${ty + origin.ty + row * height}`);
    // Nothing of a workshop is lost on the field, and no two workshops have the same entity.
    if (entity === undefined || owners.has(entity)) throw new Error(`${id}: ${prototypeId} at ${tx},${ty} is ${entity === undefined ? 'missing' : 'taken'}`);
    owners.set(entity, id);
  }
  return owners;
}

/** Workshops of every circuit; an empty name for one outside of all of them. */
export const circuitOwners = (blueprint: WiredBlueprint, owners: ReadonlyMap<number, string>): string[][] => (
  circuitNets(blueprint).map((net) => [...new Set(net.map((id) => owners.get(id) ?? ''))].sort()));

/** Entities that a red or a green wire joins, also over others; those without a wire are left out. */
export function circuitNets({ wires = [] }: Pick<WiredBlueprint, 'wires'>): number[][] {
  const next = new Map<string, string[]>();
  const join = (a: string, b: string) => next.set(a, [...next.get(a) ?? [], b]);
  for (const [from, fromConnector, to, toConnector] of wires) {
    const [a, b] = [`${from}:${fromConnector}`, `${to}:${toConnector}`];
    join(a, b);
    join(b, a);
  }
  const seen = new Set<string>();
  return [...next.keys()].flatMap((start) => {
    if (seen.has(start)) return [];
    const open = [start];
    const net = new Set<number>();
    while (open.length) {
      const at = open.pop()!;
      if (seen.has(at)) continue;
      seen.add(at);
      net.add(Number(at.split(':')[0]));
      open.push(...next.get(at)!);
    }
    return [[...net].sort((a, b) => a - b)];
  });
}
