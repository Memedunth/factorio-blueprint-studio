import type { CardinalDir } from '@fbs/ir';
import { oreGate } from './hubSection.js';
import { hubFull } from './shipCanvas.js';
import { frame } from './shipFrame.js';
import type { ShipRows, ShipSize } from './shipFrame.js';
import type { ShipCanvas } from './shipCanvas.js';
import { splitterOf, undergroundBeltOf } from './shipParts.js';

/** Left columns of the bow turrets and collectors; an armed bow is turrets only. */
const bowSlots = [-6, -4, -2, 0, 2, 4];
const bowCollectors = [-9, 6];
const armedBowSlots = [-11, -9, -7, -5, -3, -1, 1, 3, 5, 7, 9];

/**
 * Rows of side collectors and turrets between the bow and the ore crushers. Adjacent collectors catch the same chunks,
 * so they are spread evenly along the side; turrets go as close to the bow as possible.
 */
function flankPlaces(bow: number, turrets: number, collectors: number): { nets: number[]; guns: number[] } {
  const last = oreGate - 1 - collectorRows;
  const first = bow + 2 * Math.min(turrets, gunsBeforeNets);
  const nets = Array.from({ length: collectors }, (_, i) => Math.round(collectors > 1 ? first + (last - first) * i / (collectors - 1) : last));
  // An even distance between collectors: turrets fit between them without gaps.
  for (let i = 1; i < collectors; i++) nets[i]! -= (nets[i]! - nets[i - 1]! - collectorRows) % 2;
  const guns: number[] = [];
  for (let ty = bow; guns.length < turrets; ty += 2) {
    // On a short side collectors stand right against each other.
    for (const net of nets) if (ty + 1 >= net && ty < net + collectorRows) ty = net + collectorRows;
    guns.push(ty);
  }
  return { nets, guns };
}

const collectorRows = 3;
/** Fragments of destroyed asteroids hit the bow corners: turrets are dense there, collectors farther away. */
const gunsBeforeNets = 4;

/** Side height needed by turrets and collectors before the ore crushers. */
export function flankRows({ flankTurrets, flankCollectors }: ShipSize): number {
  return 2 * flankTurrets + collectorRows * flankCollectors + 2;
}

/** Rivers, turrets, collectors and dumping of excess chunks. */
export function layRivers(canvas: ShipCanvas, size: ShipSize, rows: ShipRows): void {
  const { parts } = canvas;
  const { bow, chemistryBottom: end } = rows;
  // An armed bow stretches from side to side: corner turrets take magazines from the river protrusions.
  const ledge = (river: number, out: number): ReadonlyArray<readonly [number, number]> =>
    size.armedBow ? [[out, bow], [out, bow + 1], [river, bow + 1]] : [[river, bow]];
  canvas.belt([[3, bow], ...ledge(frame.riverLeft, frame.outerArmLeft), [frame.riverLeft, end - frame.dumpRows]]);
  canvas.belt([[4, bow], ...ledge(frame.riverRight, frame.outerArmRight), [frame.riverRight, end - frame.dumpRows]]);

  // Magazines: hub -> supply belt -> heads of both rivers. The inserter from the south puts onto the far, outer lane.
  // Without research an inserter carries one at a time, so many are needed: in a swarm turrets eat up to six magazines per second.
  for (const tx of frame.feedArms) canvas.arm(parts.bulkArm, tx, -1, 'S', { inserterFilterItemId: parts.ammo.itemId });
  // The underground belt passes the inserter that carries magazines from the assembling machine into the hub.
  const tunnel = undergroundBeltOf(canvas.catalog, parts.belt);
  canvas.place(tunnel, 0, -2, 'E', { undergroundType: 'input' });
  canvas.place(tunnel, 2, -2, 'E', { undergroundType: 'output' });
  canvas.belt([[3, -2], [6, -2]]);
  // A fourth inserter on the side of the hub loads the second lane: without it the first one cannot keep up with a swarm.
  canvas.arm(parts.bulkArm, 4, 1, 'W', { inserterFilterItemId: parts.ammo.itemId });
  canvas.belt([[5, 1], [7, 1], [7, bow + 2], [0, bow + 2]]);
  for (const tx of [0, 1, 2, 3, 4, 5, 6, 7]) canvas.arm(parts.bulkArm, tx, bow + 1, 'S');

  for (const tx of size.armedBow ? armedBowSlots : bowSlots) {
    canvas.place(parts.turret, tx, bow - 3, 'N');
    canvas.arm(parts.fastArm, Math.max(tx, frame.outerArmLeft), bow - 1, 'S');
  }
  if (size.armedBow) {
    // On the left magazines are taken from the river, on the right from the supply belt.
    const inner = [...[-8, -6, -4, -2].map((tx) => [tx, bow + 1] as const), ...[0, 2, 4].map((tx) => [tx, bow + 3] as const)];
    for (const [tx, ty] of inner) {
      canvas.arm(parts.fastArm, tx, ty, 'N', { inserterFilterItemId: parts.ammo.itemId });
      canvas.place(parts.turret, tx, ty + 1, 'N');
    }
  }
  for (const tx of size.armedBow ? [] : bowCollectors) {
    canvas.place(parts.collector, tx, bow - 4, 'N');
    canvas.arm(parts.fastArm, tx + 1, bow - 1, 'N');
  }

  const sides: ReadonlyArray<{ out: CardinalDir; inward: CardinalDir; arm: number; river: number; turret: number; collector: number }> = [
    { out: 'W', inward: 'E', arm: frame.outerArmLeft, river: frame.riverLeft, turret: frame.hullLeft, collector: frame.hullLeft - 1 },
    { out: 'E', inward: 'W', arm: frame.outerArmRight, river: frame.riverRight, turret: frame.hullRight - 1, collector: frame.hullRight - 1 }
  ];
  const splitter = splitterOf(canvas.catalog, parts.belt);
  for (const { out, inward, arm, river, turret, collector } of sides) {
    const gun = (ty: number) => {
      canvas.place(parts.turret, turret, ty, out);
      canvas.arm(parts.fastArm, arm, ty + 1, inward);
    };
    const { nets, guns } = flankPlaces(bow + (size.armedBow ? 1 : 0), size.flankTurrets, size.flankCollectors);
    for (const ty of nets) {
      canvas.place(parts.collector, collector, ty, out);
      canvas.arm(parts.fastArm, arm, ty + 1, out);
    }
    guns.forEach(gun);
    const last = guns.at(-1)!;
    const stern = end - frame.dumpRows - 1;
    // Collectors and dumping near the ore crushers occupy the side: a turret takes the farthest free spot within the interval.
    const taken = (ty: number) => nets.some((top) => ty + 1 >= top && ty < top + collectorRows) || (ty >= oreGate - 1 && ty <= oreGate);
    for (let from = last; stern - from > frame.flankGap;) {
      let at = Math.max(from + frame.flankGap - 4, Math.round((from + stern) / 2));
      if (at > from + frame.flankGap) at = from + frame.flankGap;
      while (taken(at)) at--;
      gun(at);
      from = at;
    }
    gun(stern);
    // Magazines stay in the dead-end branch, so the inserters take any chunks, and the river does not stop.
    const top = end - frame.dumpRows + 1;
    canvas.place(splitter, Math.min(arm, river), top, 'S', {
      splitterFilterItemId: parts.ammo.itemId, splitterOutputPriority: arm < river ? 'right' : 'left'
    });
    canvas.belt([[arm, top + 1]], 'S');
    canvas.belt([[river, top + 1], [river, end]]);
    // While ore is short the river end is closed: metallic chunks wait for the crusher, and others that passed it go overboard.
    const { productId } = parts.oxidizer.crushing;
    canvas.arm(parts.fastArm, arm, oreGate, inward, {
      inserterFilterItemId: parts.fuel.crushing.chunkId, moreInserterFilters: [parts.melting.crushing.chunkId]
    });
    for (const ty of [end - 1, end]) canvas.arm(parts.fastArm, arm, ty, inward, { controlBehavior: hubFull(productId, size.stock.get(productId)!) });
  }
}
