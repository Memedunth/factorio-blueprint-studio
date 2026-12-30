import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { directionStep, oppositeDirection } from '../../grid/fluidGeometry.js';
import { tileKey } from '../shipCanvas.js';
import type { ShipCanvas } from '../shipCanvas.js';
import { shipParts, splitterOf, undergroundBeltOf } from '../shipParts.js';
import type { ShipParts } from '../shipParts.js';
import { heavyColumns } from './contract.js';
import type {
  AmmoFill, BuildHeavyBow, BuildHeavyFlank, HeavyArms, HeavyBowSpec, HeavyFlankHeight, HeavyGun, ModulePort
} from './contract.js';
import { heavyArms } from './weapons.js';

/** Bow and sides of a heavy ship: turrets along dead-end ammo belts, with no chunks on them. */

// --- Sketch --------------------------------------------------------------------------------------------------------

type Role = 'belt' | 'split' | 'tunnel';
interface Placement {
  what: EntityPrototype | Role;
  x: number;
  y: number;
  dir: CardinalDir;
  extra?: Partial<Pick<PlacedEntity, 'undergroundType' | 'splitterFilterItemId' | 'splitterOutputPriority' | 'turretPriority' | 'collectorFilter'>>;
}
/** A turret position together with the inserter that feeds it. */
interface Slot {
  x: number;
  y: number;
  size: number;
  armX: number;
  armY: number;
  /** The side from which the inserter takes ammo. */
  from: CardinalDir;
  long: boolean;
}

/** A module in its own coordinates: first the plan, then the layout on the canvas. */
class Sketch {
  readonly placements: Placement[] = [];
  private readonly taken = new Set<string>();
  private readonly belts = new Set<string>();
  private readonly count = new Map<HeavyGun, number>();
  arms = 0;
  /** Tiles of the belts and underground sections laid so far: the ammo stock on the belts is counted from them. */
  beltTiles = 0;

  constructor(readonly parts: ShipParts, readonly weapons: HeavyArms, readonly ownBelt?: EntityPrototype) {}

  /** How many turrets of `weapon` are already placed. */
  of(weapon: HeavyGun): number {
    return this.count.get(weapon) ?? 0;
  }

  free(x: number, y: number, width = 1, height = 1): boolean {
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) if (this.taken.has(tileKey(x + dx, y + dy))) return false;
    return true;
  }

  isBelt(x: number, y: number): boolean {
    return this.belts.has(tileKey(x, y));
  }

  put(what: Placement['what'], x: number, y: number, width: number, height: number, dir: CardinalDir = 'N', extra?: Placement['extra']): void {
    if (!this.free(x, y, width, height)) throw new Error(`Heavy ship: a module overlaps itself at (${x}, ${y})`);
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) this.taken.add(tileKey(x + dx, y + dy));
    this.placements.push({ what, x, y, dir, ...(extra && { extra }) });
  }

  /** A straight belt from (x1, y1) to (x2, y2) inclusive; empty if the end is behind the start. */
  belt(x1: number, y1: number, x2: number, y2: number, dir: CardinalDir): void {
    const [dx, dy] = directionStep[dir];
    for (let x = x1, y = y1; (x2 - x) * dx + (y2 - y) * dy >= 0; x += dx, y += dy) {
      this.put('belt', x, y, 1, 1, dir);
      this.belts.add(tileKey(x, y));
      this.beltTiles++;
    }
  }

  splitter(x: number, y: number, dir: CardinalDir, extra?: Placement['extra']): void {
    const upright = dir === 'N' || dir === 'S';
    this.put('split', x, y, upright ? 2 : 1, upright ? 1 : 2, dir, extra);
    this.beltTiles += 2;
  }

  tunnel(x1: number, y1: number, x2: number, y2: number, dir: CardinalDir): void {
    this.put('tunnel', x1, y1, 1, 1, dir, { undergroundType: 'input' });
    this.put('tunnel', x2, y2, 1, 1, dir, { undergroundType: 'output' });
    this.beltTiles += Math.abs(x2 - x1) + Math.abs(y2 - y1) + 1;
  }

  arm(x: number, y: number, from: CardinalDir, long = false): void {
    this.put(long ? this.parts.longArm : this.parts.fastArm, x, y, 1, 1, from);
    this.arms++;
  }

  turret(weapon: HeavyGun, x: number, y: number, dir: CardinalDir = 'N'): void {
    const { turret, priority } = weapon;
    this.put(turret, x, y, turret.baseWidth, turret.baseHeight, dir, { turretPriority: priority });
    this.count.set(weapon, this.of(weapon) + 1);
  }

  /**
   * A second inserter for each gun turret above the inserter row `armY`: beyond the edge of the system the outermost
   * turrets of the front row fire nonstop, and one inserter is not enough for them (test stand: empty for up to 25
   * seconds out of 600).
   */
  secondArms(armY: number, belt: number): void {
    const { baseWidth, baseHeight } = this.weapons.gun.turret;
    for (const { what, x, y } of [...this.placements]) {
      if (what !== this.weapons.gun.turret || y + baseHeight !== armY) continue;
      for (let armX = x; armX < x + baseWidth; armX++) if (this.free(armX, armY) && this.isBelt(armX, belt)) this.arm(armX, armY, 'S');
    }
  }

  serve(weapon: HeavyGun, { x, y, armX, armY, from, long }: Slot): void {
    this.turret(weapon, x, y, from === 'E' || from === 'W' ? oppositeDirection[from] : 'N');
    this.arm(armX, armY, from, long);
  }

  /** Ammo that fills the turrets and lanes; `lanes` are the lane tiles of each kind. */
  fill(lanes: AmmoFill): AmmoFill {
    const { gun, rocket, railgun } = this.weapons;
    return {
      magazines: this.of(gun) * turretFill + lanes.magazines * itemsPerLaneTile,
      rockets: this.of(rocket) * turretFill + lanes.rockets * itemsPerLaneTile,
      railRounds: this.of(railgun) * turretFill + lanes.railRounds * itemsPerLaneTile
    };
  }

  lay(canvas: ShipCanvas, tx: number, ty: number): void {
    const belt = this.ownBelt ?? canvas.parts.belt;
    const role: Record<Role, EntityPrototype> = {
      belt, split: splitterOf(canvas.catalog, belt), tunnel: undergroundBeltOf(canvas.catalog, belt)
    };
    for (const { what, x, y, dir, extra } of this.placements) canvas.place(typeof what === 'string' ? role[what] : what, tx + x, ty + y, dir, extra);
  }
}

/** An inserter puts up to 10 ammo of each kind into a turret (the rocket turret's `automated_ammo_count` is also 10 in Space Age). */
const turretFill = 10;
const itemsPerLaneTile = 4;

/** `take` positions out of `slots`, evenly. */
function spread<T>(slots: readonly T[], take: number): T[] {
  if (take >= slots.length) return [...slots];
  return Array.from({ length: take }, (_, i) => slots[take === 1 ? Math.floor((slots.length - 1) / 2) : Math.round(i * (slots.length - 1) / (take - 1))]!);
}

// --- Bow -----------------------------------------------------------------------------------------------------------

/**
 * An ammo belt serves a turret row on each side. `sides` is the number of such rows from the bow: the belt goes from the
 * trunk to the sides, and for the third row returns along the side towards the middle. `double` means a further row
 * stands behind the near one: it is fed by long-handed inserters standing between the near gun turrets.
 */
interface BeltPlan { sides: number; double: boolean }
interface BowPlan { a: BeltPlan; b: BeltPlan }

const bowPlans: readonly BowPlan[] = [1, 2, 3, 4].flatMap((a) => [false, true].flatMap((doubleA) =>
  [1, 2, 3, 4].flatMap((b) => [false, true].map((doubleB) => ({ a: { sides: a, double: doubleA }, b: { sides: b, double: doubleB } })))));

/** The far row starts this far from the belt: that is the reach of a long-handed inserter both ways. */
const farRow = 4;

/** A turret row on one side of the belt `belt`. */
interface Row { belt: number; up: boolean; height: number }

/** Belts of one group: rows from north to south and the turret rows on both sides. */
function beltRows(top: number, { sides, double }: BeltPlan, near: number, far: number, first: number): { belts: number[]; rows: Row[]; bottom: number } {
  const height = double ? farRow + far - 1 : 1 + near;
  const belts: number[] = [];
  const rows: Row[] = [];
  let y = top;
  for (let side = 0; side < sides; side++) {
    const up = side % 2 === 0;
    const own = side === 0 ? Math.max(height, first) : height;
    if (up) {
      belts.push(y + own);
      rows.push({ belt: y + own, up, height: own });
      y += own + 1;
    } else {
      rows.push({ belt: belts.at(-1)!, up, height: own });
      y += own;
    }
  }
  return { belts, rows, bottom: y };
}

/** Free positions for `size` × `size` turrets in columns `first`…`last` of a row, from the edges to the middle. */
function slotsOf(sketch: Sketch, first: number, last: number, { belt, up }: Row, size: number, far: boolean): Slot[] {
  const step = up ? -1 : 1;
  const armY = belt + step * (far ? 2 : 1);
  const near = belt + step * (far ? farRow : 2);
  const y = up ? near - size + 1 : near;
  const from: CardinalDir = up ? 'S' : 'N';
  const claimed = new Set<number>();
  const armAt = (x: number, mirrored: boolean): number | undefined => {
    const columns = Array.from({ length: size }, (_, i) => x + i);
    if (mirrored) columns.reverse();
    // Between two far gun turrets there is room left for a near one, so their inserters stand at the outer edges.
    const wanted = far ? [size === 2 && ((mirrored ? last + 1 - size - x : x - first) / size) % 2 === 1 ? columns.at(-1)! : columns[0]!] : columns;
    return wanted.find((armX) => sketch.free(armX, armY) && sketch.isBelt(armX, belt)
      && (!far || sketch.free(armX, belt + step)));
  };
  const slots: Slot[] = [];
  const tryAt = (x: number, mirrored: boolean): boolean => {
    for (let i = 0; i < size; i++) if (claimed.has(x + i)) return false;
    if (!sketch.free(x, y, size, size)) return false;
    const armX = armAt(x, mirrored);
    if (armX === undefined) return false;
    for (let i = 0; i < size; i++) claimed.add(x + i);
    slots.push({ x, y, size, armX, armY, from, long: far });
    return true;
  };
  const half = (first + last + 1) / 2;
  for (let x = first; x + size <= half;) x += tryAt(x, false) ? size : 1;
  for (let x = last + 1 - size; x >= half;) x -= tryAt(x, true) ? size : 1;
  for (let x = first; x + size <= last + 1; x++) tryAt(x, false);
  return slots.sort((a, b) => a.x - b.x);
}

/** Left columns of the railguns: room for a gun turret at the edges, the remaining gaps paired and as even as possible. */
function railColumns(width: number, count: number, size: number, edge: number): number[] {
  if (count === 0) return [];
  if (count === 1) return [Math.floor((width - size) / 2)];
  const gaps = count - 1;
  let left = width - 2 * edge - count * size;
  if (left < 0) throw new Error(`Heavy ship: ${count} railguns do not fit on ${width} tiles`);
  const base = Math.floor(left / gaps / 2) * 2;
  const sizes = Array.from({ length: gaps }, () => base);
  left -= base * gaps;
  const centreOut = sizes.map((_, i) => i).sort((a, b) => Math.abs(a - (gaps - 1) / 2) - Math.abs(b - (gaps - 1) / 2) || a - b);
  for (let i = 0; left > 0; i++, left -= 2) sizes[centreOut[i % gaps]!]! += Math.min(2, left);
  const columns = [edge];
  for (const gap of sizes) columns.push(columns.at(-1)! + size + gap);
  return columns;
}

/**
 * Two railguns in each corner, the rest evenly between them. Test stand 2.1.28, 100 000 km: huge asteroids converge on
 * the ship by 0.05-0.08 tiles for every tile forward, and those starting 36 tiles off the axis reach the stern intact. A
 * railgun hits 40 tiles away within a ±36° sector, so from behind a gun turret it saw them for about a second: three
 * trips out of eleven had losses.
 */
function cornerColumns(width: number, count: number, size: number, edge: number): number[] {
  const side = Math.min(2, Math.floor(count / 2));
  const corner = Array.from({ length: side }, (_, i) => i * size);
  const middle = railColumns(width - 2 * side * size, count - 2 * side, size, edge).map((x) => x + side * size);
  return [...corner, ...middle, ...corner.map((x) => width - size - x).reverse()];
}

/** Columns from the left side: the dead-end ammo belt of the side. */
const flankBelt = 3;

interface BowSketch {
  sketch: Sketch;
  height: number;
  /** Tiles of the ammo belts. */
  tilesA: number;
  tilesB: number;
  /** Gun turrets that take magazines from belt A. */
  gunsA: number;
  /** Lower is better: the sum of turret rows (the one closer to the bow reaches the target earlier) and the bow length. */
  cost: number;
}
/** An extra bow row is worth this many rows of shift of one gun turret. */
const rowCost = 18;
/** Against huge asteroids a long-handed inserter cannot keep the front row fed; such a plan only when others do not fit. */
const slowFrontCost = 1e6;
/** Depth of the rocket turrets matters more (test stand): first rockets 5 rows further back gave 20 clean flights out of 28 instead of 28. */
const rocketDepth = 2;

/**
 * The bow collector stands in the corner on the side columns: the axis of the nearest railgun is then 5 tiles away, and
 * the shells do not hit it (measured; at 4 tiles the collector dies). Its chunks go to the chunk belt past the rest of
 * the bow.
 */
const collectorColumns = 3;

/** The bow by the row plan; `undefined` if the turrets did not fit. */
function sketchBow(catalog: IGameDataCatalog, { hullWidth: width, weapons, collectors, collectorFilter, belt, cornerRailguns }: HeavyBowSpec, plan: BowPlan): BowSketch | undefined {
  const arms = heavyArms(catalog);
  const parts = shipParts(catalog);
  const sketch = new Sketch(parts, arms, belt);
  const gun = arms.gun.turret.baseWidth;
  const rocket = arms.rocket.turret.baseWidth;
  const rail = arms.railgun.turret;
  const reach = undergroundBeltOf(catalog, belt ?? parts.belts.at(-1)!).maxUndergroundDistance ?? 0;
  // The first row of a collector hangs over empty space.
  const front = collectors ? 1 : 0;
  const edge = collectors ? collectorColumns : 0;
  const a = beltRows(front, plan.a, gun, gun, weapons.railguns ? rail.baseHeight + 1 : 0);
  // The trunk splitter stands under the first belt, even when there are no turrets to the south.
  const b = beltRows(Math.max(a.bottom, a.belts[0]! + 2), plan.b, rocket, rocket, 0);
  const lastBelt = b.belts.at(-1)!;
  // Bow chunks pass the side ammo belt in the last two rows.
  const last = Math.max(b.bottom - 1, lastBelt + 2) + (collectors ? 2 : 0);
  const right = width - 1;
  const [stemA, stemB] = [width / 2 - 1, width / 2];

  // Trunk A from the south passes the first belt B and its splitter underground, and as far as possible: rockets stand above it.
  const [topA, topB] = [a.belts[0]!, b.belts[0]!];
  const surface = Math.max(topB + 2 - reach - 1, topA + 2);
  sketch.belt(stemA, last, stemA, topB + 3, 'N');
  sketch.tunnel(stemA, topB + 2, stemA, surface, 'N');
  sketch.belt(stemA, surface - 1, stemA, topA + 2, 'N');
  sketch.splitter(stemA, topA + 1, 'N');

  /** From the trunk to the side, along it and back as a second row. */
  const branch = (belts: readonly number[], back: (row: number) => void) => {
    const [first, second] = belts;
    if (second === undefined) return;
    for (const [x, dir] of [[edge, 'E'], [right - edge, 'W']] as const) {
      sketch.belt(x, first!, x, second - 1, 'S');
      sketch.belt(x, second, x, second, dir);
    }
    back(second);
  };
  /** A second row of belt towards the middle. The last tile faces the stern: otherwise ammo would drift into the trunk on the wrong lane. */
  const inward = (row: number, from: number, to: number, toRight: number) => {
    sketch.belt(from, row, to - 1, row, 'E');
    sketch.belt(to, row, to, row, 'S');
    sketch.belt(right - from, row, toRight + 1, row, 'W');
    sketch.belt(toRight, row, toRight, row, 'S');
  };
  const straight = (row: number, from: number, to: number) => {
    sketch.belt(from, row, to, row, 'W');
    sketch.belt(right - from, row, right - to, row, 'E');
  };
  // Bow chunks run next to the end of belt A, so its last tile faces the stern.
  straight(topA, stemA, edge + (a.belts.length > 1 || collectors ? 1 : 0));
  if (a.belts.length === 1 && collectors) for (const x of [edge, right - edge]) sketch.belt(x, topA, x, topA, 'S');
  branch(a.belts, (row) => inward(row, edge + 1, stemA - 1, stemB));
  const tilesA = sketch.beltTiles;
  sketch.belt(stemB, last, stemB, topB + 2, 'N');
  sketch.splitter(stemA, topB + 1, 'N');
  if (collectors) {
    straight(topB, stemA, flankBelt + 1);
    for (const x of [flankBelt, right - flankBelt]) sketch.belt(x, topB, x, b.belts.length > 1 ? lastBelt - 2 : lastBelt, 'S');
    if (b.belts.length > 1) {
      sketch.splitter(flankBelt, lastBelt - 1, 'S');
      sketch.splitter(right - flankBelt - 1, lastBelt - 1, 'S');
      for (const x of [flankBelt, right - flankBelt]) sketch.belt(x, lastBelt, x, lastBelt, 'S');
      inward(lastBelt, flankBelt + 1, stemA - 1, stemB + 1);
    }
  } else if (b.belts.length > 1) {
    straight(topB, stemA, 1);
    branch(b.belts, (row) => {
      sketch.belt(1, row, 1, row, 'E');
      sketch.belt(right - 1, row, right - 1, row, 'W');
      sketch.splitter(flankBelt - 1, row, 'E');
      sketch.splitter(right - flankBelt + 1, row, 'W');
      inward(row, flankBelt, stemA - 1, stemB + 1);
    });
  } else {
    straight(topB, stemA, flankBelt + 2);
    sketch.splitter(flankBelt + 1, topB, 'W');
    sketch.splitter(right - flankBelt - 1, topB, 'E');
    straight(topB, flankBelt, 0);
  }
  for (const x of [flankBelt, right - flankBelt]) {
    sketch.belt(x, lastBelt + 1, x, collectors ? last - 3 : last, 'S');
    if (collectors) sketch.tunnel(x, last - 2, x, last, 'S');
  }
  const tilesB = sketch.beltTiles - tilesA;
  if (collectors) {
    const net = parts.collector;
    for (const [x, from, to, dir] of [[0, flankBelt - 1, flankBelt + 1, 'E'], [width - net.baseWidth, right - flankBelt + 1, right - flankBelt - 1, 'W']] as const) {
      sketch.put(net, x, 0, net.baseWidth, net.baseHeight, 'N', collectorFilter && { collectorFilter });
      sketch.arm(from, net.baseHeight, 'N');
      sketch.belt(from, net.baseHeight + 1, from, last - 2, 'S');
      sketch.belt(from, last - 1, dir === 'E' ? to - 1 : to + 1, last - 1, dir);
      sketch.belt(to, last - 1, to, last, 'S');
    }
  }

  for (const x of (cornerRailguns ? cornerColumns : railColumns)(width - 2 * edge, weapons.railguns, rail.baseWidth, gun)) {
    sketch.turret(arms.railgun, edge + x, front);
    sketch.arm(edge + x + 1, topA - 1, 'S');
  }
  const fillRow = (weapon: HeavyGun, wanted: number, row: Row, far = false) => {
    const slots = spread(slotsOf(sketch, edge, right - edge, row, weapon.turret.baseWidth, far), wanted - sketch.of(weapon));
    for (const slot of slots) sketch.serve(weapon, slot);
  };
  for (const row of b.rows) fillRow(arms.rocket, weapons.rockets, row, plan.b.double);
  for (const row of a.rows) {
    if (plan.a.double) fillRow(arms.gun, weapons.guns, row, true);
    fillRow(arms.gun, weapons.guns, row);
  }
  if (weapons.railguns) sketch.secondArms(a.rows[0]!.belt - 1, topA);
  const gunsA = sketch.of(arms.gun);
  // The remaining gun turrets go into the gaps of the rocket rows and behind the side belts: there is a magazine lane there too.
  for (const row of b.rows) fillRow(arms.gun, weapons.guns, row);
  for (let y = lastBelt + 1; y + gun - 1 <= last; y++) {
    for (const [x, armX, beltX, from] of [[0, gun, flankBelt, 'E'], [width - gun, right - gun, right - flankBelt, 'W']] as const) {
      if (sketch.of(arms.gun) >= weapons.guns || !sketch.free(x, y, gun, gun)) continue;
      const armY = [y, y + 1].find((row) => sketch.free(armX, row) && sketch.isBelt(beltX, row));
      if (armY !== undefined) sketch.serve(arms.gun, { x, y, size: gun, armX, armY, from, long: false });
    }
  }
  if (sketch.of(arms.gun) < weapons.guns || sketch.of(arms.rocket) < weapons.rockets) return undefined;
  const depth = sketch.placements.reduce((sum, { what, y }) => sum + (what === arms.rocket.turret ? rocketDepth * y : what === arms.gun.turret ? y : 0), 0);
  const slow = plan.a.double && weapons.railguns ? slowFrontCost : 0;
  return { sketch, height: last + 1, tilesA, tilesB, gunsA, cost: depth + rowCost * last + slow };
}

export const heavyBow: BuildHeavyBow = (catalog, spec) => {
  heavyColumns(spec.hullWidth);
  // Ahead of the railguns the corner collectors are safe (16 of 16); on the way to Aquilo at level 3 they were destroyed
  // in 7 flights out of 32: there the sides have to catch the ore.
  if (spec.collectors !== 0 && spec.collectors !== 2) throw new Error('Heavy ship: the bow has a collector in each corner or none');
  let best: BowSketch | undefined;
  for (const plan of bowPlans) {
    const found = sketchBow(catalog, spec, plan);
    if (found && (!best || found.cost < best.cost)) best = found;
  }
  if (!best) throw new Error(`Heavy ship: ${spec.weapons.guns} guns and ${spec.weapons.rockets} rocket turrets do not fit on a ${spec.hullWidth}-tile bow`);
  const { sketch, height, tilesA, tilesB, gunsA } = best;
  const { hullWidth: width, weapons } = spec;
  const { gun, rocket, railgun } = sketch.weapons;
  const lane = ((spec.belt ?? sketch.parts.belts.at(-1)!).beltCapacity ?? 0) / 2;
  const flow = ({ turret, ammoId }: HeavyGun, count: number, lanes = 1) =>
    Math.min(lane * lanes, count * turret.turret!.shotsPerSecond / catalog.getAmmo!(ammoId)!.shotsPerItem);
  const port = (item: string, dx: number, perSecond: number, side?: ModulePort['lane']): ModulePort =>
    ({ kind: 'belt', item, dx, dy: height - 1, side: 'S', ...(side && { lane: side }), perSecond });
  const [stemA, stemB] = [width / 2 - 1, width / 2];
  const gunsB = weapons.guns - gunsA;
  const chunks = sketch.parts.fastArm.beltItemsPerSecond ?? 0;
  return {
    width, height, voids: [], weapons, collectors: spec.collectors,
    averagePowerKW: powerKW(sketch, spec.collectors),
    inlets: [
      ...(weapons.railguns
        ? [port(gun.ammoId, stemA, flow(gun, gunsA), 'left'), port(railgun.ammoId, stemA, flow(railgun, weapons.railguns), 'right')]
        : [port(gun.ammoId, stemA, flow(gun, gunsA, 2))]),
      port(rocket.ammoId, stemB, flow(rocket, weapons.rockets + 2 * weapons.flankRockets), 'left'),
      port(gun.ammoId, stemB, flow(gun, gunsB + 2 * weapons.flankGuns), 'right')
    ],
    outlets: [
      ...[flankBelt, width - 1 - flankBelt].flatMap((x) =>
        [port(rocket.ammoId, x, flow(rocket, weapons.flankRockets), 'left'), port(gun.ammoId, x, flow(gun, weapons.flankGuns), 'right')]),
      ...(spec.collectors ? [flankBelt + 1, width - 2 - flankBelt] : []).map((dx): ModulePort =>
        ({ kind: 'belt', dx, dy: height - 1, side: 'S', perSecond: chunks }))
    ],
    fill: sketch.fill({ magazines: tilesA * (weapons.railguns ? 1 : 2) + tilesB, rockets: tilesB, railRounds: weapons.railguns ? tilesA : 0 }),
    lay: (canvas, tx, ty) => sketch.lay(canvas, tx, ty)
  };
};

/** Consumption in flight: inserters and collectors work only part of the time, a railgun charges for every shot. */
function powerKW(sketch: Sketch, collectors: number): number {
  const { parts, weapons, arms } = sketch;
  return arms * armDuty * (parts.fastArm.electricPowerKW ?? 0) + collectors * collectorDuty * (parts.collector.electricPowerKW ?? 0)
    + sketch.of(weapons.railgun) * railShotKJ * railShotsPerSecond;
}
/** Test stand: bow and sides without collectors use 113 kW for 52 inserters, six collectors add 85 kW. */
const armDuty = 0.04;
const collectorDuty = 0.2;
/** Railgun `energy_per_shot` (game files 2.1.28): the catalog has only the 11 MJ buffer. */
export const railShotKJ = 10_000;
/** 100 000 km beyond the edge at level 12; at level 8 it is 0.30. */
export const railShotsPerSecond = 0.42;

// --- Side ----------------------------------------------------------------------------------------------------------

/** Columns of the left side: the collector and the rocket turret stick out of the hull by one tile. */
const flankColumns = { out: 0, gun: 1, arm: 3, ammo: 4, chunk: 5, width: 6 };
const flankSizes = { gun: 2, rocket: 3, net: 3 } as const;

export const heavyFlankHeight: HeavyFlankHeight = ({ guns, rockets, collectors }) =>
  flankSizes.gun * guns + flankSizes.rocket * rockets + flankSizes.net * collectors;

/**
 * A side segment. A rocket turret has no room left for an inserter in three hull columns, so it, like the collector,
 * sticks out by one tile; there is foundation under it. A long-handed inserter moves chunks from the collector over the
 * ammo belt.
 */
export const heavyFlank: BuildHeavyFlank = (catalog, { hullWidth, side, height, guns, rockets, collectors, collectorFilter, reserved = collectors, chunkFlow = 'S' }) => {
  heavyColumns(hullWidth);
  const needed = heavyFlankHeight({ guns, rockets, collectors });
  if (needed > height) throw new Error(`Heavy ship: the flank needs ${needed} rows, not ${height}`);
  const sketch = new Sketch(shipParts(catalog), heavyArms(catalog));
  const { width, out, gun: gunColumn, arm, ammo, chunk } = flankColumns;
  const west = side === 'W';
  const at = (x: number, size = 1) => west ? x : width - size - x;
  const outward: CardinalDir = west ? 'W' : 'E';
  const inward = oppositeDirection[outward];
  const { gun, rocket } = sketch.weapons;
  const items = ([[gun, guns, flankSizes.gun], [rocket, rockets, flankSizes.rocket], [undefined, collectors, flankSizes.net]] as const)
    // The last gun turret stands at the very bottom of the side: only it reaches the stern. The top of the side is covered by the bow.
    .flatMap(([weapon, count, size]) => Array.from({ length: count }, (_, i) => ({ weapon, size, share: (i + (weapon === gun ? 1 : 0.5)) / count })))
    .sort((a, b) => a.share - b.share);
  let used = 0;
  let lastArm = -1;
  let lastRocket = -1;
  let nets = 0;
  items.forEach(({ weapon, size }, index) => {
    const y = used + Math.round((height - needed) * (index + 1) / items.length);
    used += size;
    if (!weapon) {
      const filtered = Math.floor((nets + 1) * reserved / collectors) > Math.floor(nets * reserved / collectors);
      nets++;
      sketch.put(sketch.parts.collector, at(out, size), y, size, size, outward, collectorFilter && filtered ? { collectorFilter } : undefined);
      sketch.arm(at(arm), y + 1, outward, true);
      return;
    }
    const x = at(weapon === gun ? gunColumn : out, size);
    sketch.serve(weapon, { x, y, size, armX: at(arm), armY: y + 1, from: inward, long: false });
    lastArm = y + 1;
    if (weapon === rocket) lastRocket = lastArm;
  });
  // Past the last rocket turret rockets would only lie on the belt: a splitter with a filter and a dead-end output stops them.
  let gate = lastRocket + 1;
  while (gate < lastArm && !sketch.free(at(arm), gate)) gate++;
  const gated = lastRocket >= 0 && gate < lastArm;
  sketch.belt(at(ammo), 0, at(ammo), gated ? gate - 1 : lastArm, 'S');
  const rocketTiles = sketch.beltTiles;
  if (gated) {
    sketch.splitter(Math.min(at(arm), at(ammo)), gate, 'S', { splitterFilterItemId: rocket.ammoId, splitterOutputPriority: west ? 'right' : 'left' });
    sketch.belt(at(ammo), gate + 1, at(ammo), lastArm, 'S');
  }
  const tiles = sketch.beltTiles;
  const south = chunkFlow === 'S';
  if (south) sketch.belt(at(chunk), 0, at(chunk), height - 1, 'S');
  else {
    sketch.belt(at(chunk), height - 1, at(chunk), 1, 'N');
    sketch.belt(at(chunk), 0, at(chunk), 0, inward);
  }
  const flow = ({ turret, ammoId }: HeavyGun, count: number) => count * turret.turret!.shotsPerSecond / catalog.getAmmo!(ammoId)!.shotsPerItem;
  const chunks: Pick<ModulePort, 'kind' | 'dx' | 'perSecond'> = { kind: 'belt', dx: at(chunk), perSecond: collectors * (sketch.parts.longArm.beltItemsPerSecond ?? 0) };
  return {
    width, height, voids: [], averagePowerKW: powerKW(sketch, collectors),
    inlets: [
      ...(tiles ? [
        { kind: 'belt', item: rocket.ammoId, dx: at(ammo), dy: 0, side: 'N', lane: 'left', perSecond: flow(rocket, rockets) } as const,
        { kind: 'belt', item: gun.ammoId, dx: at(ammo), dy: 0, side: 'N', lane: 'right', perSecond: flow(gun, guns) } as const
      ] : []),
      { ...chunks, dy: south ? 0 : height - 1, side: south ? 'N' : 'S', perSecond: 0 }
    ],
    outlets: [south ? { ...chunks, dy: height - 1, side: 'S' } : { ...chunks, dy: 0, side: inward }],
    fill: sketch.fill({ magazines: tiles, rockets: rocketTiles, railRounds: 0 }),
    lay: (canvas, tx, ty) => sketch.lay(canvas, tx, ty)
  };
};
