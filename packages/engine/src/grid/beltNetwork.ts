import type { IGameDataCatalog, PlacedEntity, PortSpec, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { getEntityFootprint } from './tileGrid.js';
import { directionStep, oppositeDirection } from './fluidGeometry.js';
import { cachedNetwork } from './networkCache.js';
import { inserterReach } from './inserterGeometry.js';
import { isSplitter, isUndergroundBelt } from './entityRoles.js';
import { undergroundNoInputMessage, undergroundNoOutputMessage, undergroundUntypedMessage } from '../validators/validatorMessages.js';

export const tileKey = (tx: number, ty: number) => `${tx},${ty}`;

export function inserterEndpoints(inserter: PlacedEntity, tiles: ReadonlyMap<string, PlacedEntity>) {
  const [dx, dy] = directionStep[inserter.dir];
  const reach = inserterReach(inserter.prototypeId);
  return [
    tiles.get(tileKey(inserter.tx + reach * dx, inserter.ty + reach * dy)),
    tiles.get(tileKey(inserter.tx - reach * dx, inserter.ty - reach * dy))
  ] as const;
}

export function traceConveyors(start: PlacedEntity | undefined, next: ReadonlyMap<number, PlacedEntity>) {
  const path: PlacedEntity[] = [];
  const seen = new Set<number>();
  for (let belt = start; belt && !seen.has(belt.id); belt = next.get(belt.id)) {
    seen.add(belt.id);
    path.push(belt);
  }
  return path;
}

export interface ConveyorBranch {
  path: PlacedEntity[];
  children: ConveyorBranch[];
  splitters: PlacedEntity[];
}

export function traceConveyorBranches(
  start: PlacedEntity | undefined,
  network: Pick<ReturnType<typeof buildBeltNetwork>, 'prototypes' | 'tiles' | 'conveyors' | 'next'>
): ConveyorBranch | undefined {
  if (!start) return undefined;
  const visitedBelts = new Set<number>();
  const visitedSplitters = new Set<number>();

  const trace = (entry: PlacedEntity): ConveyorBranch => {
    const path: PlacedEntity[] = [];
    for (let belt: PlacedEntity | undefined = entry; belt && !visitedBelts.has(belt.id); belt = network.next.get(belt.id)) {
      visitedBelts.add(belt.id);
      path.push(belt);
    }
    const children: ConveyorBranch[] = [];
    const splitters: PlacedEntity[] = [];
    const tail = path.at(-1);
    if (tail && tail.undergroundType !== 'input') {
      const [dx, dy] = directionStep[tail.dir];
      const ahead = network.tiles.get(tileKey(tail.tx + dx, tail.ty + dy));
      if (ahead && isSplitter(network.prototypes.get(ahead.prototypeId)) && ahead.dir === tail.dir) {
        const queue = [ahead];
        while (queue.length) {
          const splitter = queue.shift()!;
          if (visitedSplitters.has(splitter.id)) continue;
          visitedSplitters.add(splitter.id);
          splitters.push(splitter);
          const proto = network.prototypes.get(splitter.prototypeId)!;
          const { width, height } = getEntityFootprint(proto, splitter.dir);
          const [sdx, sdy] = directionStep[splitter.dir];
          for (let ox = 0; ox < width; ox++) {
            for (let oy = 0; oy < height; oy++) {
              const outKey = tileKey(splitter.tx + ox + sdx, splitter.ty + oy + sdy);
              const outBelt = network.conveyors.get(outKey);
              if (outBelt && !visitedBelts.has(outBelt.id) && outBelt.dir !== oppositeDirection[splitter.dir]
                && !(outBelt.undergroundType === 'output' && outBelt.dir === splitter.dir)) {
                children.push(trace(outBelt));
                continue;
              }
              const outTile = network.tiles.get(outKey);
              if (outTile && outTile.id !== splitter.id && !visitedSplitters.has(outTile.id)
                && isSplitter(network.prototypes.get(outTile.prototypeId)) && outTile.dir === splitter.dir) {
                queue.push(outTile);
              }
            }
          }
        }
      }
    }
    return { path, children, splitters };
  };

  return trace(start);
}

export function flattenConveyorBranches(root: ConveyorBranch | undefined): { belts: PlacedEntity[]; splitters: PlacedEntity[] } {
  const belts: PlacedEntity[] = [];
  const splitters: PlacedEntity[] = [];
  const visit = (branch: ConveyorBranch) => {
    belts.push(...branch.path);
    splitters.push(...branch.splitters);
    for (const child of branch.children) visit(child);
  };
  if (root) visit(root);
  return { belts, splitters };
}

export function buildBeltNetwork(bp: SpatialBlueprintIR, catalog: IGameDataCatalog) {
  const network = cachedNetwork('belt', bp, () => beltNetworkOf(bp, catalog));
  // The callers add their own issues, so each of them gets its own list on top of the shared maps.
  const issues = [...network.issues];
  return { ...network, issues, issue: issueInto(issues, bp) };
}

function issueInto(issues: ValidationIssue[], bp: SpatialBlueprintIR) {
  return (code: string, entity: PlacedEntity, message: string, from?: PlacedEntity) => {
    issues.push({
      code, message, severity: 'error', blockId: bp.id,
      entityIds: from ? [from.id, entity.id] : [entity.id],
      tile: { tx: entity.tx, ty: entity.ty }
    });
  };
}

function beltNetworkOf(bp: SpatialBlueprintIR, catalog: IGameDataCatalog) {
  const prototypes = new Map(bp.entities.map((entity) => [entity.prototypeId, catalog.getEntity(entity.prototypeId)]));
  const tiles = new Map<string, PlacedEntity>();
  const conveyors = new Map<string, PlacedEntity>();
  const entrances: PlacedEntity[] = [];
  const exits: PlacedEntity[] = [];
  const issues: ValidationIssue[] = [];
  const next = new Map<number, PlacedEntity>();
  const previous = new Map<number, PlacedEntity[]>();

  const issue = issueInto(issues, bp);

  for (const entity of bp.entities) {
    const prototype = prototypes.get(entity.prototypeId)!;
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) tiles.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
    }
    if (prototype.category === 'belt') conveyors.set(tileKey(entity.tx, entity.ty), entity);
    if (!isUndergroundBelt(prototype)) continue;
    conveyors.set(tileKey(entity.tx, entity.ty), entity);
    if (entity.undergroundType === 'input') entrances.push(entity);
    else if (entity.undergroundType === 'output') exits.push(entity);
    else issue('UNDERGROUND_BELT_PAIR', entity, undergroundUntypedMessage);
  }

  const pairedExits = new Set<number>();
  for (const entrance of entrances) {
    const [dx, dy] = directionStep[entrance.dir];
    const maxGap = prototypes.get(entrance.prototypeId)!.maxUndergroundDistance ?? 0;
    // The catalog measures the empty span, excluding the two endpoints.
    for (let distance = 1; distance <= maxGap + 1; distance++) {
      const candidate = conveyors.get(tileKey(entrance.tx + dx * distance, entrance.ty + dy * distance));
      if (candidate?.prototypeId !== entrance.prototypeId) continue;
      // The game joins the nearest mouth of the same belt on the line, an opposite one too: a foreign mouth ends the search.
      if (candidate.dir !== entrance.dir && candidate.dir !== oppositeDirection[entrance.dir]) continue;
      if (candidate.dir === entrance.dir && candidate.undergroundType === 'output' && !pairedExits.has(candidate.id)) {
        next.set(entrance.id, candidate);
        pairedExits.add(candidate.id);
      }
      break;
    }
    if (!next.has(entrance.id)) issue('UNDERGROUND_BELT_PAIR', entrance, undergroundNoOutputMessage);
  }
  for (const exit of exits) {
    if (!pairedExits.has(exit.id)) issue('UNDERGROUND_BELT_PAIR', exit, undergroundNoInputMessage);
  }

  for (const conveyor of conveyors.values()) {
    if (conveyor.undergroundType === 'input') continue;
    const [dx, dy] = directionStep[conveyor.dir];
    const destination = conveyors.get(tileKey(conveyor.tx + dx, conveyor.ty + dy));
    if (!destination || destination.dir === oppositeDirection[conveyor.dir]) continue;
    if (destination.undergroundType === 'output' && destination.dir === conveyor.dir) continue;
    next.set(conveyor.id, destination);
  }

  for (const conveyor of conveyors.values()) {
    const destination = next.get(conveyor.id);
    if (!destination) continue;
    const incoming = previous.get(destination.id) ?? [];
    incoming.push(conveyor);
    previous.set(destination.id, incoming);
  }

  const atPort = (port: PortSpec) => {
    const offset = port.offsetTile;
    if (port.isFluid || offset === undefined) return undefined;
    switch (port.side) {
      case 'top': return conveyors.get(tileKey(offset, 0));
      case 'bottom': return conveyors.get(tileKey(offset, bp.height - 1));
      case 'left': return conveyors.get(tileKey(0, offset));
      case 'right': return conveyors.get(tileKey(bp.width - 1, offset));
    }
  };

  return { prototypes, tiles, conveyors, next, previous, atPort, issues };
}
