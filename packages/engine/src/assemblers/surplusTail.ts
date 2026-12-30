import type { BlockPort, CardinalDir, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import type { CodecPlacedEntity, WiredBlueprint } from '../codec/blueprintCodec.js';
import { isPipe, isPowerPole } from '../grid/entityRoles.js';
import { beltTransferRate, mixedArmRate, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { toPortSpec } from '../stamps/blockPorts.js';
import { recyclingWork, storageChest } from '../stamps/recyclerOverflow.js';
import { asCompactBlueprint } from './compactBlueprint.js';

/** Length of one stage along the output belt and the rows below it that it occupies. */
const pitch = 9;
const depth = 5;
/** No more stages are placed: a factory should not make that much surplus. */
const maxUnits = 4;
/** The longest tunnel of a foreign belt under a stage (the row right below the output belt). */
const tunnel = 7;

const compass: readonly CardinalDir[] = ['E', 'S', 'W', 'N'];

/**
 * Diverting surplus of a finished product outside the wall of a single factory. A Gleba factory dies when its output
 * stands still: machines stop, mash, jelly, fuel and bacteria spoil in place, and after an hour the factory has nothing
 * to restart with (stand: five of six factories at 1/s with 0.1/s taken from them went dead). Players do not let the belt
 * stand: a splitter gives the product to the consumer, and what it does not take goes to a recycler. The stage is the same
 * as behind the scrap sorter (`recyclerOverflow`, verified on the stand): recycling products return through a chest with
 * priority until they are gone.
 *
 * Stages stand along the extended output belt. Other ports of that side are extended to the new wall, tunnelling under
 * the stage. `undefined` - diversion is impossible: the product cannot be recycled, there is fluid in the way, the tunnel
 * is too short or the pole too far.
 */
export function withSurplusRecycler(bp: SpatialBlueprintIR, itemId: string, beltEntityIds: { belt: string; splitter: string; underground: string },
  catalog: IGameDataCatalog): SpatialBlueprintIR | undefined {
  const ports = bp.ports;
  const outlets = ports?.filter(({ direction, resourceId, kind }) => direction === 'out' && resourceId === itemId && kind === 'item') ?? [];
  const category = catalog.getRecyclingRecipe?.(itemId)?.category;
  const recycler = catalog.listEntities?.().filter(({ id, craftingCategories, craftingSpeed }) =>
    category && craftingSpeed && craftingCategories?.includes(category) && catalog.getRecipesProducing(id).length > 0).sort((a, b) => (a.id < b.id ? -1 : 1))[0];
  if (!ports || outlets.length !== 1 || !recycler || bp.snapToGrid || bp.rails?.length) return undefined;
  const outlet = outlets[0]!;
  const size = getEntityFootprint(recycler, 'W');
  const { belt, splitter, underground } = beltEntityIds;
  const laneRate = catalog.getEntity(belt).beltCapacity! / 2;
  if (size.width !== 4 || size.height !== 2 || (catalog.getEntity(underground).maxUndergroundDistance ?? 0) + 1 < tunnel) return undefined;
  const arm = shortInserters(catalog, laneRate, 1, true).prototype;
  let perItem: number;
  try {
    const { seconds, transfers } = recyclingWork(catalog, recycler.craftingSpeed!)(itemId);
    // The arm takes different recycling products one at a time: on the stand one stage with a `fast-inserter` slowed a
// 1/s factory to 0.87/s.
    const mixed = catalog.getRecyclingRecipe!(itemId)!.results.some((product) => product.itemId !== itemId);
    perItem = Math.max(seconds, transfers / Math.min(laneRate, mixed ? mixedArmRate(catalog) : beltTransferRate(arm)));
  } catch {
    return undefined;
  }
  const units = Math.ceil(outlet.ratePerSecond * perItem - 1e-9);
  if (units > maxUnits) return undefined;
  const length = units * pitch;

  // Local axes: `u` points outward from the wall (E), `v` to the right of that direction (S). Rotation by `turn` quarters.
  const turn = compass.indexOf(outlet.side);
  const rotate = (x: number, y: number, w: number, h: number): [number, number] =>
    [[x, y], [-(y + h - 1), x], [-(x + w - 1), -(y + h - 1)], [y, -(x + w - 1)]][turn] as [number, number];
  const facing = (dir: CardinalDir) => compass[(compass.indexOf(dir) + turn) % 4]!;
  let nextId = Math.max(0, ...bp.entities.map(({ id }) => id)) + 1;
  const firstEntityId = nextId;
  const entities: CodecPlacedEntity[] = [...bp.entities];
  const put = (prototypeId: string, u: number, v: number, dir: CardinalDir, extra: Partial<PlacedEntity> = {}) => {
    const { width, height } = getEntityFootprint(catalog.getEntity(prototypeId), dir);
    const [dx, dy] = rotate(u + 1, v, width, height);
    const entity: PlacedEntity = { prototypeId, tx: outlet.tx + dx, ty: outlet.ty + dy, dir: facing(dir), ...extra, id: nextId++ };
    entities.push(entity);
    return entity;
  };
  const poleProto = logisticPalette(catalog).pole;
  const chest = storageChest(catalog);
  const poles: PlacedEntity[] = [];
  for (let unit = 0; unit < units; unit++) {
    const fork = unit * pitch + 1;
    for (let u = fork - 1; u < fork - 1 + pitch; u++) if (u !== fork) put(belt, u, 0, 'E');
    put(splitter, fork, 0, 'E', { splitterOutputPriority: 'left' });
    put(belt, fork + 1, 1, 'E');
    put(belt, fork + 2, 1, 'E');
    put(splitter, fork + 3, 1, 'E', { splitterInputPriority: 'right' });
    put(belt, fork + 4, 1, 'E');
    put(arm.id, fork + 4, 2, 'N');
    put(recycler.id, fork + 3, 3, 'W', { overflowRecycler: true });
    put(chest.id, fork + 2, 4, 'N');
    put(arm.id, fork + 2, 3, 'S');
    put(belt, fork + 2, 2, 'E');
    poles.push(put(poleProto.id, fork + 5, 2, 'N'));
  }

  // Other ports of this side: a belt to the new wall, with a tunnel under the stage.
  const across = ({ tx, ty }: BlockPort) => [ty - outlet.ty, outlet.tx - tx, outlet.ty - ty, tx - outlet.tx][turn]!;
  const neighbours = ports.filter((port) => port.side === outlet.side && port !== outlet);
  const fluidRows = neighbours.filter(({ kind }) => kind === 'fluid').map(across).sort((a, b) => a - b);
  if (fluidRows.some((v, index) => (v >= -1 && v <= depth) || v - (fluidRows[index - 1] ?? -Infinity) < 2)) return undefined;
  const pipe = catalog.listEntities!().find(isPipe);
  for (const port of neighbours) {
    const v = across(port);
    const out = port.direction === 'out';
    const spans = v < 1 || v >= depth ? [] : Array.from({ length: units }, (_, unit): [number, number] => {
      const fork = unit * pitch + 1;
      return v === 1 ? [fork - 1, fork + 6] : v === 2 ? [fork + 1, fork + 6] : [fork + 1, fork + 7];
    });
    for (let u = 0; u < length; u++) {
      const span = spans.find(([from, to]) => u >= from && u <= to);
      if (port.kind === 'fluid') {
        if (!pipe) return undefined;
        put(pipe.id, u, v, 'N');
      } else if (!span) put(belt, u, v, out ? 'E' : 'W');
      else if (u === span[0] || u === span[1]) {
        put(underground, u, v, out ? 'E' : 'W', { undergroundType: (u === span[0]) === out ? 'input' : 'output' });
      }
    }
  }

  // Power: from the nearest pole of the factory to the first stage, then stage to stage.
  const wires: Array<readonly [number, number]> = [...(bp as WiredBlueprint).powerConnections ?? []];
  const taken = new Set<string>();
  const reachOf = ({ prototypeId }: PlacedEntity) => catalog.getEntity(prototypeId).wireReach ?? 0;
  const centre = (entity: PlacedEntity) => {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    return [entity.tx + width / 2, entity.ty + height / 2] as const;
  };
  const distance = (a: PlacedEntity, b: PlacedEntity) => { const [ax, ay] = centre(a); const [bx, by] = centre(b); return Math.sqrt((ax - bx) * (ax - bx) + (ay - by) * (ay - by)); };
  for (const entity of entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) {
      const key = `${entity.tx + dx},${entity.ty + dy}`;
      if (entity.id >= firstEntityId && taken.has(key)) return undefined;
      taken.add(key);
    }
  }
  const nearest = (to: PlacedEntity) => bp.entities.filter(({ prototypeId }) => isPowerPole(catalog.getEntity(prototypeId)))
    .sort((a, b) => distance(a, to) - distance(b, to) || a.id - b.id)[0];
  const source = nearest(poles[0]!);
  if (!source) return undefined;
  let last = poles[0]!;
  while (distance(last, source) > Math.min(reachOf(last), reachOf(source))) {
    const reach = reachOf(last);
    let best: PlacedEntity | undefined;
    for (let dx = -Math.floor(reach); dx <= reach; dx++) for (let dy = -Math.floor(reach); dy <= reach; dy++) {
      const candidate: PlacedEntity = { prototypeId: poleProto.id, tx: last.tx + dx, ty: last.ty + dy, dir: 'N', id: nextId };
      if (taken.has(`${candidate.tx},${candidate.ty}`) || distance(last, candidate) > reach) continue;
      if (candidate.tx < 0 || candidate.ty < 0 || candidate.tx >= bp.width || candidate.ty >= bp.height) continue;
      if (distance(candidate, source) < (best ? distance(best, source) : distance(last, source)) - 1e-9) best = candidate;
    }
    if (!best) return undefined;
    entities.push(best);
    nextId++;
    taken.add(`${best.tx},${best.ty}`);
    wires.push([last.id, best.id]);
    last = best;
  }
  wires.push([last.id, source.id]);
  for (let unit = 1; unit < units; unit++) {
    if (distance(poles[unit - 1]!, poles[unit]!) > reachOf(poles[unit]!)) return undefined;
    wires.push([poles[unit - 1]!.id, poles[unit]!.id]);
  }

  // New bounding box: the output wall moves out by `length`, a stage may also extend past the adjacent wall.
  let [left, top, right, bottom] = [0, 0, bp.width, bp.height];
  for (const entity of entities.slice(bp.entities.length)) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    left = Math.min(left, entity.tx); top = Math.min(top, entity.ty);
    right = Math.max(right, entity.tx + width); bottom = Math.max(bottom, entity.ty + height);
  }
  const wall = [right - bp.width, bottom - bp.height, -left, -top];
  // A wall that a stage pushed sideways would tear the ports of that side away from the edge.
  if (compass.some((side, index) => side !== outlet.side && wall[index]! > 0 && ports.some((port) => port.side === side))) return undefined;
  const moved = <T extends { tx: number; ty: number }>(thing: T): T => ({ ...thing, tx: thing.tx - left, ty: thing.ty - top });
  const [stepX, stepY] = [[length, 0], [0, length], [-length, 0], [0, -length]][turn] as [number, number];
  const outer = (port: BlockPort): BlockPort => moved(port.side === outlet.side ? { ...port, tx: port.tx + stepX, ty: port.ty + stepY } : port);
  const newPorts = ports.map(outer);
  const compact = asCompactBlueprint(bp);
  // A stage is part of the routes between blocks, not a block: the checks treat only the first IDs as blocks
// (`validateCompactBelts`).
  const perimeter = (port: BlockPort) => (ports.some(({ tx, ty, direction, resourceId }) =>
    tx === port.tx && ty === port.ty && direction === port.direction && resourceId === port.resourceId) ? outer(port) : moved(port));
  return {
    ...bp, width: right - left, height: bottom - top, entities: entities.map(moved), ports: newPorts,
    inputs: newPorts.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: newPorts.filter(({ direction }) => direction === 'out').map(toPortSpec),
    powerConnections: wires,
    description: [bp.description, `Surplus ${itemId}: what the consumer does not take goes to a recycler, so the factory never stops.`].filter(Boolean).join('\n'),
    ...(compact && { composition: {
      blocks: compact.composition.blocks.map((block) => ({ ...moved(block), ports: block.ports.map(moved) })),
      beltFlows: compact.composition.beltFlows.map(({ source: from, target, rate }) => ({ source: perimeter(from), target: perimeter(target), rate })),
      fluidGroups: compact.composition.fluidGroups.map((group) => group.map(perimeter))
    } })
  } as SpatialBlueprintIR;
}
