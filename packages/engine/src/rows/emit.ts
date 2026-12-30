import type { BlockPort, BlueprintWire, CardinalDir, IGameDataCatalog, PlacedEntity, PortSpec } from '@fbs/ir';
import { RED_CIRCUIT_CONNECTOR } from '../codec/blueprintCodec.js';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { beaconItems, spatialMachineEffects } from '../productionEffects.js';
import { DEFAULT_CIRCUIT_REACH } from '../validators/circuitRule.js';
import { channelFrame, channelHeight } from './beaconRows.js';
import { beltHops, pipeRun } from './channel.js';
import { EmitError, PoleError } from './emitErrors.js';
import { fluidPinAt } from './model.js';
import type { RowProblem } from './model.js';
import { wirePoles } from './poles.js';
import type { Pole } from './poles.js';
import type { FluidReserve } from './replay.js';
import type { Placement, RoutedSegment, Routing } from './route.js';

export { EmitError, PoleError } from './emitErrors.js';
export { placePoles, wirePoles } from './poles.js';
export type { Pole } from './poles.js';

type Put = Omit<PlacedEntity, 'id'>;

const specSide: Record<CardinalDir, PortSpec['side']> = { N: 'top', E: 'right', S: 'bottom', W: 'left' };
const opposite: Record<CardinalDir, CardinalDir> = { N: 'S', S: 'N', E: 'W', W: 'E' };
/** Rounded-up consumers may take more than planned; with this much headroom the inserter does not need a second one. */
const armReserve = 1.5;

/** Top tile of every row and channel: `trackY(c, 1)` is the first track of channel `c`. */
export function verticals(routing: Routing) {
  const { channels, geometry } = routing;
  const rowY: number[] = [];
  const firstTrackY: number[] = [];
  let y = 0;
  channels.forEach(({ segments, solution }, channel) => {
    firstTrackY.push(y + channelFrame(geometry, channel, segments.length > 0).above);
    y += channelHeight(geometry, channel, segments.length > 0, solution.tracks);
    if (channel < channels.length - 1) {
      rowY.push(y);
      y += geometry.rowHeights[channel]!;
    }
  });
  return { rowY, trackY: (channel: number, track: number) => firstTrackY[channel]! + track - 1, height: y };
}

/** The real entities of the layout: machines, beacons, inserters, belts, pipes and poles; IDs follow the `(ty, tx)` order. */
export function emitBlueprint(problem: RowProblem, placement: Placement, routing: Routing, catalog: IGameDataCatalog, label: string,
  reserves: readonly FluidReserve[] = []): WiredBlueprint {
  try {
    return emitLayout(problem, placement, routing, catalog, label, false, reserves);
  } catch (error) {
    if (!(error instanceof PoleError)) throw error;
    // A spare inserter may have taken the last free tile next to a machine: then poles go first and spare inserters into what is left.
    return emitLayout(problem, placement, routing, catalog, label, true, reserves);
  }
}

function emitLayout(problem: RowProblem, placement: Placement, routing: Routing, catalog: IGameDataCatalog, label: string, polesFirst: boolean,
  reserves: readonly FluidReserve[]): WiredBlueprint {
  if (!routing.feasible) throw new EmitError('The routing leaves nets or channels unsolved');
  const { geometry, channels, width } = routing;
  const { rowY, trackY, height } = verticals(routing);
  const belt = catalog.getBeltEntityId(problem.beltTier);
  const tunnel = catalog.getUndergroundBeltEntityId(problem.beltTier);
  const { pole, pipe, pipeToGround } = problem.prototypes;
  const beacon = catalog.getEntity(problem.prototypes.beacon);
  const pipeReach = catalog.getEntity(pipeToGround).maxUndergroundDistance!;
  const entities: Put[] = [];
  const tiles = new Map<number, Put>();
  const at = (x: number, y: number) => y * width + x;
  const put = (entity: Put) => {
    const { width: w, height: h } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) {
      const [x, y] = [entity.tx + dx, entity.ty + dy];
      if (x < 0 || y < 0 || x >= width || y >= height) throw new EmitError(`${entity.prototypeId} leaves the layout at (${x}, ${y})`);
      const other = tiles.get(at(x, y));
      if (other) throw new EmitError(`${entity.prototypeId} overlaps ${other.prototypeId} at (${x}, ${y})`);
      tiles.set(at(x, y), entity);
    }
    entities.push(entity);
  };

  for (const { machine, row, x, dy } of geometry.machines) {
    const { kind } = problem.machines[machine]!;
    put({
      prototypeId: kind.prototypeId, tx: x, ty: rowY[row]! + dy, dir: placement.flipped[machine] && kind.rotatable ? 'S' : 'N',
      recipeId: kind.recipeId, ...(kind.items && { items: kind.items })
    });
  }
  for (const { row, x } of geometry.beacons) {
    put({ prototypeId: beacon.id, tx: x, ty: rowY[row]! + Math.floor((geometry.rowHeights[row]! - beacon.baseHeight) / 2), dir: 'N', items: beaconItems(catalog, beacon) });
  }
  for (const { row, x, unit } of geometry.directs) {
    const { direct, machines } = problem.units[unit]!;
    // Producers stand at even positions of a unit (a pair is `[producer, consumer]`): an inserter takes from the machine on the left if it is the producer.
    const left = machines.findIndex((id) => geometry.machines[id]!.x + problem.machines[id]!.kind.width === x);
    const producerLeft = left % 2 === 0;
    const dy = geometry.machines[machines[0]!]!.dy;
    for (let index = 0; index < direct!.count; index++) {
      put({ prototypeId: direct!.prototypeId, tx: x, ty: rowY[row]! + dy + index, dir: producerLeft ? 'W' : 'E' });
    }
  }

  const inputs: PortSpec[] = [];
  const outputs: PortSpec[] = [];
  const ports: BlockPort[] = [];
  const addPort = (segment: RoutedSegment, side: 'E' | 'W', direction: 'in' | 'out', y: number) => {
    const { itemId, isFluid, rate } = problem.nets[segment.net]!;
    const id = `${itemId}-${direction}-${side}${y}`;
    (direction === 'in' ? inputs : outputs).push({ id, itemId, isFluid, ratePerSec: rate, laneCount: 1, side: specSide[side], offsetTile: y });
    ports.push({
      id, side, tx: side === 'W' ? 0 : width - 1, ty: y, direction, resourceId: itemId, kind: isFluid ? 'fluid' : 'item', ratePerSecond: rate,
      capacity: isFluid ? Infinity : catalog.getEntity(belt).beltCapacity!
    });
  };

  // Inserter columns on faces: channel → machine → taken.
  const faceSlots = new Map<string, boolean[]>();
  // Spare inserters are placed after all required ones: into free face columns where an inserter runs almost at its limit.
  const spare: Array<() => void> = [];
  let chosen: Pole[] = [];
  const outward: Array<{ x: number; y: number; near: CardinalDir | undefined }> = [];
  /** Pipes of every fluid: reserves are read from them (`reserves`). */
  const fluidOf = new Map<Put, string>();
  channels.forEach(({ segments, links, solution }, channel) => {
    const { tracks, track } = solution;
    const y = (t: number) => trackY(channel, t);
    // Tiles of foreign crossings: a belt that crosses them goes under.
    const stubs = new Set(segments.flatMap((segment, index) => segment.stubs.map(({ x, side }) => `${track[index]! + (side === 'top' ? -1 : 1)}:${x}`)));
    segments.forEach((segment, index) => {
      const t = track[index]!;
      const link = links.find(({ from }) => from === index);
      if (segment.fluid) {
        const first = entities.length;
        for (const { x, mouth } of pipeRun(segment.joints!, pipeReach)) {
          put({ prototypeId: mouth ? pipeToGround : pipe, tx: x, ty: y(t), dir: mouth ?? 'N' });
        }
        if (segment.entry === 'edge' || segment.exit === 'edge') {
          addPort(segment, segment.entry === 'edge' ? 'W' : 'E', problem.nets[segment.net]!.fromOutside ? 'in' : 'out', y(t));
        }
        for (const { x, side, pin } of segment.stubs) {
          const top = side === 'top';
          const outward: CardinalDir = top ? 'N' : 'S';
          const edge = top ? 0 : tracks + 1;
          const next = top ? t - 1 : t + 1;
          if (pin && next === edge) {
            put({ prototypeId: pipe, tx: x, ty: y(next), dir: 'N' });
            continue;
          }
          // The mouth next to a track faces it, the second half of the pair stands next to the machine or in the channel past the row.
          put({ prototypeId: pipeToGround, tx: x, ty: y(next), dir: opposite[outward] });
          if (pin) put({ prototypeId: pipeToGround, tx: x, ty: y(edge), dir: outward });
          else if (pin === false) {
            const row = top ? channel - 1 : channel;
            const machine = geometry.machines.find((m) => m.row === row && m.x <= x && x < m.x + problem.machines[m.machine]!.kind.width)!;
            const { kind } = problem.machines[machine.machine]!;
            put({ prototypeId: pipeToGround, tx: x, ty: rowY[row]! + machine.dy + (top ? kind.height : -1), dir: outward });
          }
        }
        for (const entity of entities.slice(first)) if (entity.prototypeId === pipe) fluidOf.set(entity, problem.nets[segment.net]!.itemId);
        return;
      }
      const start = segment.dir === 1 ? segment.a : segment.b;
      const end = segment.dir === 1 ? segment.b : segment.a;
      const along: CardinalDir = segment.dir === 1 ? 'E' : 'W';
      let turn: CardinalDir = along;
      if (segment.exit === 'down') turn = 'S';
      else if (segment.exit === 'up') turn = 'N';
      else if (link) turn = track[link.to]! > t ? 'S' : 'N';
      const hops = beltHops(segment).filter(([from, to]) => {
        for (let x = from + 1; x < to; x++) if (stubs.has(`${t}:${x}`)) return true;
        return false;
      });
      for (let x = start; x !== end + segment.dir; x += segment.dir) {
        const hop = hops.find(([from, to]) => from <= x && x <= to);
        if (hop) {
          const first = (segment.dir === 1 ? hop[0] : hop[1]) === x;
          if (x === hop[0] || x === hop[1]) put({ prototypeId: tunnel, tx: x, ty: y(t), dir: along, undergroundType: first ? 'input' : 'output' });
          continue;
        }
        if (x === end && segment.exit === 'none' && (segment.leak! < 0 || segment.leak! >= width)) {
          outward.push({ x, y: y(t), near: t === 1 && channel > 0 ? 'N' : t === tracks && channel < channels.length - 1 ? 'S' : undefined });
        }
        put({ prototypeId: belt, tx: x, ty: y(t), dir: x === end ? turn : along });
      }
      for (const { x, side } of segment.stubs) {
        const leaving = x === end && (segment.exit === 'down' || segment.exit === 'up') && (segment.exit === 'down') === (side === 'bottom');
        const dir: CardinalDir = leaving ? turn : side === 'top' ? 'S' : 'N';
        put({ prototypeId: tunnel, tx: x, ty: y(side === 'top' ? t - 1 : t + 1), dir, undergroundType: leaving ? 'input' : 'output' });
      }
      if (link) {
        const to = track[link.to]!;
        const step = Math.sign(to - t);
        const gap = Math.abs(to - t) - 1;
        if (gap === 1) put({ prototypeId: belt, tx: end, ty: y(t + step), dir: turn });
        else if (gap > 1) {
          put({ prototypeId: tunnel, tx: end, ty: y(t + step), dir: turn, undergroundType: 'input' });
          put({ prototypeId: tunnel, tx: end, ty: y(to - step), dir: turn, undergroundType: 'output' });
        }
      }
      if (segment.entry === 'edge') addPort(segment, segment.dir === 1 ? 'W' : 'E', 'in', y(t));
      if (segment.exit === 'edge') addPort(segment, segment.dir === 1 ? 'E' : 'W', 'out', y(t));

      for (const pin of segment.arms) {
        const top = pin.side === 'top';
        const near = top ? t === 1 : t === tracks;
        const { kind } = problem.machines[pin.machine]!;
        const { x } = geometry.machines[pin.machine]!;
        const solid = kind.solids.find(({ net }) => net === segment.net)!;
        const arms = near ? solid.near : solid.far;
        const key = `${channel}:${pin.machine}:${pin.side}`;
        const slots = faceSlots.get(key) ?? new Array<boolean>(kind.width).fill(false);
        faceSlots.set(key, slots);
        for (const fluid of kind.fluids) {
          const place = fluidPinAt(kind, fluid, placement.flipped[pin.machine] ? 'S' : 'N');
          if ((place.side === 'bottom') === top) slots[place.dx] = true;
        }
        // A producer drops at the upstream start of a face, a consumer takes at the end: facing each other they stay compatible.
        const order = Array.from({ length: kind.width }, (_, dx) => dx);
        if ((segment.dir === 1) !== (solid.role === 'out')) order.reverse();
        const row = geometry.machines[pin.machine]!.row;
        const centres = [
          ...geometry.beacons.filter((b) => b.row === row).map((b) => b.x + 1),
          ...geometry.directs.filter((d) => d.row === row).map((d) => d.x)
        ];
        const far = (dx: number) => Number(!centres.some((c) => Math.abs(c - (x + dx)) <= 3));
        const deadEnd = (problem.beaconless || geometry.bands) && !near && segment.exit === 'none' && (segment.leak! < 0 || segment.leak! >= width) ? end : -1;
        order.sort((a, b) => far(a) - far(b) || Number(x + a === deadEnd) - Number(x + b === deadEnd));
        const fill = (wanted: number, spareNow = false) => {
          let left = wanted;
          for (const dx of order) {
            if (!left) break;
            if (spareNow && polesFirst && !chosen.some((p) => Math.abs(p.x - x - dx) <= 3 && Math.abs(p.y - y(top ? 0 : tracks + 1)) <= 3)) continue;
            if (slots[dx] || tiles.has(at(x + dx, y(top ? 0 : tracks + 1)))) {
              if (!slots[dx] && !polesFirst) throw new EmitError(`Arm slot (${x + dx}, ${y(top ? 0 : tracks + 1)}) is taken`);
              continue;
            }
            slots[dx] = true;
            left--;
            const machineSide: CardinalDir = top ? 'N' : 'S';
            put({ prototypeId: arms.prototypeId, tx: x + dx, ty: y(top ? 0 : tracks + 1), dir: solid.role === 'out' ? machineSide : opposite[machineSide] });
          }
          return left;
        };
        const capacity = arms.count * catalog.getEntity(arms.prototypeId).beltItemsPerSecond!;
        if (capacity < Math.min(solid.full, armReserve * solid.rate)) spare.push(() => void fill(1, true));
        if (fill(arms.count)) throw new EmitError(`No arm slot for ${kind.recipeId}`);
      }
    });
  });

  if (!polesFirst) for (const add of spare) add();
  const poles = placeSlotPoles(entities, tiles, width, height, catalog, pole, slotTiles(problem, routing, rowY, height));
  chosen = poles;
  for (const { x, y } of poles) put({ prototypeId: pole, tx: x, ty: y, dir: 'N' });
  if (polesFirst) for (const add of spare) add();
  for (const end of outward) {
    const isBelt = (yy: number) => {
      const e = tiles.get(at(end.x, yy));
      return !!e && (e.prototypeId === belt || e.prototypeId === tunnel);
    };
    const options: Array<[CardinalDir, number]> = [['N', end.y - 1], ['S', end.y + 1]];
    const ok = options.filter(([, yy]) => yy >= 0 && yy < height && !isBelt(yy));
    const pickDir = ok.find(([d]) => d === end.near) ?? ok[0];
    if (!pickDir) {
      // If both side tiles are taken, the outer dead-end segment is trimmed when no inserter takes from it.
      const step = end.x === 0 ? 1 : -1;
      const reads = (rx: number) => ([[end.y - 1, false], [end.y + 1, false], [end.y - 2, true], [end.y + 2, true]] as const).some(([yy, long]) => {
        const e = yy >= 0 && yy < height ? tiles.get(at(rx, yy)) : undefined;
        return !!e && isInserter(catalog.getEntity(e.prototypeId)) && (e.prototypeId === problem.prototypes.longArm) === long;
      });
      if (!reads(end.x) && tiles.get(at(end.x + step, end.y))?.prototypeId === belt) {
        entities.splice(entities.indexOf(tiles.get(at(end.x, end.y))!), 1);
        tiles.delete(at(end.x, end.y));
        continue;
      }
    }
    if (!pickDir) throw new EmitError('Outward dead end cannot be turned');
    tiles.get(at(end.x, end.y))!.dir = pickDir[0];
  }
  const placedEntities = [...entities];
  let finalWidth = width;
  const pairedWest: Array<{ net: RowProblem['nets'][number]; ty: number }> = [];
  channels.forEach(({ segments, solution }, channel) => {
    segments.forEach((segment, index) => {
      if (segment.fluid || segment.entry !== 'edge' || segment.dir !== 1) return;
      const net = problem.nets[segment.net]!;
      if (net.fromOutside && net.partner !== undefined) pairedWest.push({ net, ty: trackY(channel, solution.track[index]!) });
    });
  });
  if (pairedWest.length) {
    pairedWest.sort((a, b) => a.ty - b.ty);
    const isPairedPort = (port: BlockPort) => port.side === 'W' && pairedWest.some(({ net, ty }) => port.ty === ty && port.resourceId === net.itemId);
    const otherWest = ports.filter((port) => port.side === 'W' && !isPairedPort(port));
    const blockedY = new Set(otherWest.map((port) => port.ty));
    let bestCenters: number[] | undefined;
    let bestTravel = Infinity;
    const chosenCenters: number[] = [];
    const pickCenters = (idx: number, minCenter: number, usedX2: Set<number>, travel: number) => {
      if (idx === pairedWest.length) {
        if (travel < bestTravel) {
          bestTravel = travel;
          bestCenters = [...chosenCenters];
        }
        return;
      }
      const ty = pairedWest[idx]!.ty;
      for (let my = minCenter; my <= height - 2; my++) {
        if (blockedY.has(my - 1) || blockedY.has(my) || blockedY.has(my + 1)) continue;
        const lo = Math.min(my, ty);
        const hi = Math.max(my, ty);
        let ok = true;
        for (let y = lo; y <= hi; y++) {
          if (blockedY.has(y) || usedX2.has(y)) { ok = false; break; }
        }
        if (!ok) continue;
        const nextTravel = travel + hi - lo;
        if (nextTravel >= bestTravel) continue;
        for (let y = lo; y <= hi; y++) usedX2.add(y);
        chosenCenters.push(my);
        pickCenters(idx + 1, my + 3, usedX2, nextTravel);
        chosenCenters.pop();
        for (let y = lo; y <= hi; y++) usedX2.delete(y);
      }
    };
    pickCenters(0, 1, new Set(), 0);
    if (!bestCenters) throw new EmitError('No west T-merge layout for paired external inputs');
    // Merge columns: ports, the merge itself, the way to the track. Recorded pairs do without the first, level ones without the third too.
    const lean = problem.paired === true;
    const first = lean ? -1 : 0;
    const mergeWidth = first + (lean && bestTravel === 0 ? 2 : 3);
    finalWidth = width + mergeWidth;
    for (const entity of placedEntities) entity.tx += mergeWidth;
    for (const p of poles) p.x += mergeWidth;
    for (const port of ports) if (port.side === 'E') port.tx = finalWidth - 1;
    for (const port of otherWest) {
      for (let x = 0; x < mergeWidth; x++) {
        placedEntities.push(port.kind === 'fluid'
          ? { prototypeId: pipe, tx: x, ty: port.ty, dir: 'N' }
          : { prototypeId: belt, tx: x, ty: port.ty, dir: port.direction === 'in' ? 'E' : 'W' });
      }
    }
    for (let i = ports.length - 1; i >= 0; i--) if (isPairedPort(ports[i]!)) ports.splice(i, 1);
    for (let i = inputs.length - 1; i >= 0; i--) {
      const inp = inputs[i]!;
      if (inp.side === 'left' && pairedWest.some(({ net, ty }) => inp.offsetTile === ty && inp.itemId === net.itemId)) inputs.splice(i, 1);
    }
    const beltCap = catalog.getEntity(belt).beltCapacity!;
    pairedWest.forEach(({ net, ty }, idx) => {
      const my = bestCenters![idx]!;
      const pRate = net.partnerRate ?? net.rate / 2;
      const aRate = net.rate - pRate;
      if (!lean) placedEntities.push({ prototypeId: belt, tx: 0, ty: my - 1, dir: 'E' }, { prototypeId: belt, tx: 0, ty: my + 1, dir: 'E' });
      const x = first + 1;
      placedEntities.push(
        { prototypeId: belt, tx: x, ty: my - 1, dir: 'S' },
        { prototypeId: belt, tx: x, ty: my + 1, dir: 'N' },
        { prototypeId: belt, tx: x, ty: my, dir: 'E' }
      );
      if (my === ty) {
        if (mergeWidth > x + 1) placedEntities.push({ prototypeId: belt, tx: x + 1, ty, dir: 'E' });
      } else {
        const step = ty > my ? 1 : -1;
        const vdir: CardinalDir = step === 1 ? 'S' : 'N';
        for (let cy = my; cy !== ty; cy += step) placedEntities.push({ prototypeId: belt, tx: x + 1, ty: cy, dir: vdir });
        placedEntities.push({ prototypeId: belt, tx: x + 1, ty, dir: 'E' });
      }
      for (const [itemId, rate, py] of [[net.itemId, aRate, my - 1], [net.partner!, pRate, my + 1]] as const) {
        const id = `${itemId}-in-W${py}`;
        inputs.push({ id, itemId, isFluid: false, ratePerSec: rate, laneCount: 1, side: 'left', offsetTile: py });
        ports.push({ id, side: 'W', tx: 0, ty: py, direction: 'in', resourceId: itemId, kind: 'item', ratePerSecond: rate, capacity: beltCap });
      }
    });
  }
  const atFinal = (x: number, y: number) => y * finalWidth + x;
  const placed = placedEntities.sort((a, b) => a.ty - b.ty || a.tx - b.tx).map((entity, index): PlacedEntity => ({ ...entity, id: index + 1 }));
  const ids = new Map(placed.filter(({ prototypeId }) => prototypeId === pole).map(({ id, tx, ty }) => [atFinal(tx, ty), id]));
  const powerConnections = wirePoles(poles, catalog, pole).map(([a, b]): [number, number] => [
    ids.get(atFinal(poles[a]!.x, poles[a]!.y))!, ids.get(atFinal(poles[b]!.x, poles[b]!.y))!
  ]);
  // `placedEntities` is already sorted in place, so the number in it is the number in `placed`.
  const pipes = placedEntities.flatMap((entity, index) => {
    const fluid = fluidOf.get(entity);
    return fluid === undefined ? [] : [{ fluid, pipe: placed[index]! }];
  });
  const wires = wireReserves(reserves, placed, pipes, catalog, pole);
  const blueprint: WiredBlueprint = {
    id: 'row-factory', label, width: finalWidth, height, entities: placed, inputs, outputs, ports, production: problem.production, powerConnections,
    ...(wires.length && { wires })
  };
  if (problem.beaconRows) blueprint.production = coveredProduction(blueprint, problem, catalog);
  return blueprint;
}

/**
 * A plan with beacon rows: every machine sees at least as many beacons as planned, but more near the junctions. The
 * validator compares `beaconCount` for equality, so a recipe whose machines see different counts goes without that
 * field: the validator computes every machine's speed from the blueprint anyway. A lack of beacons is an error here.
 */
function coveredProduction(blueprint: WiredBlueprint, problem: RowProblem, catalog: IGameDataCatalog): RowProblem['production'] {
  const effectsAt = spatialMachineEffects(blueprint, catalog);
  const seen = new Map<string, number[]>();
  for (const entity of blueprint.entities) {
    if (entity.recipeId) seen.set(entity.recipeId, [...(seen.get(entity.recipeId) ?? []), effectsAt(entity).beaconCount]);
  }
  return problem.production.map((node) => {
    const planned = node.beaconCount;
    const counts = seen.get(node.recipeId) ?? [];
    if (planned === undefined || counts.every((count) => count === planned)) return node;
    if (counts.some((count) => count < planned)) throw new EmitError(`A machine of ${node.recipeId} sees fewer than ${planned} beacons`);
    const { beaconCount: _planned, ...rest } = node;
    return rest;
  });
}

/**
 * Fluid reserves: the condition `fluid > above` on every machine of the recipe and a red wire to the pipe of that fluid,
 * direct if it is within reach, otherwise through one already placed pole (the shortest; on a tie, the first by
 * `(ty, tx)`). Only one pipe goes to a pole: two in one network would add up their readings.
 */
function wireReserves(reserves: readonly FluidReserve[], placed: readonly PlacedEntity[], pipes: ReadonlyArray<{ fluid: string; pipe: PlacedEntity }>,
  catalog: IGameDataCatalog, poleId: string): BlueprintWire[] {
  const wires: BlueprintWire[] = [];
  if (!reserves.length) return wires;
  // Centres in doubled integers, as in `CircuitRule`.
  const size = (entity: PlacedEntity) => getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
  const gap = (a: PlacedEntity, b: PlacedEntity) => {
    const [fa, fb] = [size(a), size(b)];
    return (2 * (a.tx - b.tx) + fa.width - fb.width) ** 2 + (2 * (a.ty - b.ty) + fa.height - fb.height) ** 2;
  };
  const direct = 4 * DEFAULT_CIRCUIT_REACH ** 2;
  const relayed = 4 * Math.min(DEFAULT_CIRCUIT_REACH, catalog.getEntity(poleId).wireReach!) ** 2;
  const poles = placed.filter(({ prototypeId }) => prototypeId === poleId);
  const pipeOfPole = new Map<number, number>();
  for (const { fluid, recipe, above } of reserves) {
    const sources = pipes.filter((entry) => entry.fluid === fluid).map(({ pipe }) => pipe);
    const machines = placed.filter(({ recipeId }) => recipeId === recipe);
    if (!sources.length || !machines.length) throw new EmitError(`Reserve of ${fluid} for ${recipe}: no such pipe or machine`);
    for (const machine of machines) {
      if (machine.controlBehavior) throw new EmitError(`${recipe} already has a circuit condition`);
      let best: { length: number; pipe: PlacedEntity; pole?: PlacedEntity } | undefined;
      for (const pipe of sources) {
        const length = gap(pipe, machine);
        if (length <= direct && (!best || length < best.length)) best = { length, pipe };
      }
      if (!best) for (const pole of poles) {
        const toMachine = gap(pole, machine);
        if (toMachine > relayed) continue;
        for (const pipe of sources) {
          const toPipe = gap(pipe, pole);
          if (toPipe > relayed || (pipeOfPole.get(pole.id) ?? pipe.id) !== pipe.id) continue;
          const length = Math.sqrt(toPipe) + Math.sqrt(toMachine);
          if (!best || length < best.length) best = { length, pipe, pole };
        }
      }
      if (!best) throw new EmitError(`Reserve of ${fluid} for ${recipe}: no pipe or relay pole within reach`);
      machine.controlBehavior = {
        circuit_enabled: true,
        circuit_condition: { first_signal: { type: 'fluid', name: fluid }, constant: above, comparator: '>' }
      };
      const { pipe, pole } = best;
      if (!pole) wires.push([pipe.id, RED_CIRCUIT_CONNECTOR, machine.id, RED_CIRCUIT_CONNECTOR]);
      else {
        if (!pipeOfPole.has(pole.id)) wires.push([pipe.id, RED_CIRCUIT_CONNECTOR, pole.id, RED_CIRCUIT_CONNECTOR]);
        pipeOfPole.set(pole.id, pipe.id);
        wires.push([pole.id, RED_CIRCUIT_CONNECTOR, machine.id, RED_CIRCUIT_CONNECTOR]);
      }
    }
  }
  return wires;
}

export interface PoleSlot extends Pole {
  kind: 'centre' | 'beside' | 'direct' | 'flank';
}

const SLOT_BONUS: Readonly<Record<PoleSlot['kind'], number>> = {
  direct: 3,
  centre: 2,
  flank: 1,
  beside: 0
};

/** Pole slots in the row geometry: inserter tracks next to a beacon, side flanks in taller rows and direct insertion columns. */
export function slotTiles(problem: RowProblem, routing: Routing, rowY: readonly number[], height: number): PoleSlot[] {
  const { geometry, width } = routing;
  const byTile = new Map<number, PoleSlot>();
  const add = (slot: PoleSlot) => {
    const key = slot.y * width + slot.x;
    const prev = byTile.get(key);
    if (!prev || SLOT_BONUS[slot.kind] > SLOT_BONUS[prev.kind]) byTile.set(key, slot);
  };
  const bw = problem.beaconSize.width;
  for (const { row, x } of geometry.beacons) {
    const h = geometry.rowHeights[row]!;
    const pad = Math.floor((h - problem.beaconSize.height) / 2);
    const ys: Array<[number, boolean]> = [[rowY[row]! - 1, false], [rowY[row]! + h, false]];
    for (let d = 0; d < pad; d++) ys.push([rowY[row]! + d, true], [rowY[row]! + h - 1 - d, true]);
    for (const [y, flank] of ys) {
      if (y < 0 || y >= height) continue;
      for (let dx = 0; dx < bw; dx++) {
        add({ x: x + dx, y, kind: flank ? 'flank' : dx === 1 ? 'centre' : 'beside' });
      }
    }
  }
  for (const { row, x, unit } of geometry.directs) {
    const { direct, machines } = problem.units[unit]!;
    const top = rowY[row]! + geometry.machines[machines[0]!]!.dy;
    for (let d = direct!.count; d < 3; d++) add({ x, y: top + d, kind: 'direct' });
    if (direct!.count >= 3) {
      for (const y of [rowY[row]! - 1, rowY[row]! + geometry.rowHeights[row]!]) {
        if (y >= 0 && y < height) add({ x, y, kind: 'direct' });
      }
    }
  }
  if (problem.beaconless || geometry.bands) {
    rowY.forEach((top, row) => {
      const h = geometry.rowHeights[row]!;
      for (const y of [top - 1, top + h]) {
        if (y < 0 || y >= height) continue;
        for (let x = 0; x < width; x++) add({ x, y, kind: x % 4 === 1 ? 'centre' : 'beside' });
      }
      const free = geometry.free[row]!;
      for (let x = 0; x < width; x++) {
        if (!free[x]) continue;
        for (let y = top; y < top + h; y++) add({ x, y, kind: 'flank' });
      }
    });
  }
  return [...byTile.values()];
}

function placeSlotPoles(
  entities: readonly Put[],
  tiles: ReadonlyMap<number, Put>,
  width: number,
  height: number,
  catalog: IGameDataCatalog,
  poleId: string,
  slots: readonly PoleSlot[]
): Pole[] {
  const prototype = catalog.getEntity(poleId);
  const radius = prototype.powerSupplyRadius!;
  const reach = prototype.wireReach!;
  const consumers = entities
    .filter(({ prototypeId }) => (catalog.getEntity(prototypeId).electricPowerKW ?? 0) > 0)
    .map(({ prototypeId, tx, ty, dir }) => ({ tx, ty, ...getEntityFootprint(catalog.getEntity(prototypeId), dir) }));
  const covers = ({ x, y }: Pole, item: (typeof consumers)[number]) =>
    item.tx < x + 0.5 + radius && item.tx + item.width > x + 0.5 - radius
    && item.ty < y + 0.5 + radius && item.ty + item.height > y + 0.5 - radius;
  const near = (a: Pole, b: Pole) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 <= reach ** 2;
  const open = slots.filter(({ x, y }) => !tiles.has(y * width + x));
  const sets = open.map((pole) => consumers.flatMap((item, index) => (covers(pole, item) ? [index] : [])));
  const left = new Set(consumers.keys());
  let picked: number[] = [];
  for (;;) {
    let best = -1;
    let score = 0;
    sets.forEach((set, index) => {
      const gain = set.filter((item) => left.has(item)).length;
      if (!gain) return;
      const value = 8 * gain + SLOT_BONUS[open[index]!.kind];
      if (value > score) [best, score] = [index, value];
    });
    if (best < 0) break;
    picked.push(best);
    for (const item of sets[best]!) left.delete(item);
  }
  if (left.size) throw new PoleError(`${left.size} consumers have no slot for a pole`, left.size);
  for (const index of [...picked]) {
    const rest = picked.filter((other) => other !== index);
    if (sets[index]!.every((item) => rest.some((other) => sets[other]!.includes(item)))) picked = rest;
  }
  const poles: Pole[] = picked.map((index) => open[index]!);
  for (;;) {
    const part = component(poles, near);
    if (part.size === poles.length) return poles;
    const from = new Map<number, number>();
    const queue: number[] = [];
    open.forEach((tile, index) => {
      if ([...part].some((pole) => near(poles[pole]!, tile))) {
        from.set(index, -1);
        queue.push(index);
      }
    });
    const others = poles.filter((_, index) => !part.has(index));
    let found = -1;
    for (const index of queue) {
      if (others.some((pole) => near(pole, open[index]!))) {
        found = index;
        break;
      }
      open.forEach((tile, next) => {
        if (from.has(next) || !near(tile, open[index]!)) return;
        from.set(next, index);
        queue.push(next);
      });
    }
    if (found < 0) throw new PoleError('Slot poles cannot be joined', 1);
    for (let index = found; index >= 0; index = from.get(index)!) poles.push(open[index]!);
  }
}

function component(poles: readonly Pole[], near: (a: Pole, b: Pole) => boolean): Set<number> {
  const part = new Set([0]);
  for (const index of part) poles.forEach((pole, other) => {
    if (!part.has(other) && near(poles[index]!, pole)) part.add(other);
  });
  return part;
}
