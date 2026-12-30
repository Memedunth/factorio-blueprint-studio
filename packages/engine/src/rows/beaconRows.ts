import type { RowProblem } from './model.js';
import type { Crossing, Geometry } from './route.js';

/**
 * Beacon rows between machine rows (`Placement.beaconRows`). No inserter row is needed next to beacons, so the channel
 * between a beacon row and a machine row is the tracks plus one inserter row: with one track it is two tiles, and the
 * beacon (reach three) still affects the machine. A crossing through a beacon row puts its mouths in the row itself, in
 * a column without a beacon, so beacons are placed after the paths: in solid runs between the crossing columns.
 */

/** Inserter rows above and below the channel tracks and the minimum number of its tracks. */
export function channelFrame({ rowHeights, bands }: Pick<Geometry, 'rowHeights' | 'bands'>, channel: number, busy: boolean): { above: number; below: number; least: number } {
  const last = rowHeights.length;
  const outer = channel === 0 || channel === last;
  if (outer && !busy) return { above: 0, below: 0, least: 0 };
  const [over, under] = [!!bands?.[channel - 1], !!bands?.[channel]];
  // An empty channel next to beacons disappears: the machines stand right against them.
  if (!busy && (over || under)) return { above: 0, below: 0, least: 0 };
  return { above: Number(channel > 0 && !over), below: Number(channel < last && !under), least: outer || over || under ? 0 : 1 };
}

export const channelHeight = (geometry: Pick<Geometry, 'rowHeights' | 'bands'>, channel: number, busy: boolean, tracks: number): number => {
  const { above, below, least } = channelFrame(geometry, channel, busy);
  return above + below + (busy ? Math.max(least, tracks) : least);
};

/** A solid run of a beacon row: first column and number of beacons. */
interface Run {
  row: number;
  x: number;
  count: number;
}

/** A beacon affects a machine when the beacon's left column lies in `[lo, hi]`. */
interface Sight {
  machine: number;
  lo: number;
  hi: number;
}

const seenIn = ({ x, count }: Run, { lo, hi }: Sight, pitch: number) =>
  Math.max(0, Math.min(count - 1, Math.floor((hi - x) / pitch)) - Math.max(0, Math.ceil((lo - x) / pitch)) + 1);

/**
 * The beacons of all beacon rows and how many beacons the machines lack in total (0: every machine sees its
 * `MachineKind.beacons`). Rows are handled one by one: in every free run the offset (less than the beacon width) is
 * taken at which the machines get the most still-needed beacons; outer beacons nobody needs are not placed.
 */
export function placeBeaconRows(problem: RowProblem, geometry: Geometry, rowY: readonly number[], crossings: readonly Pick<Crossing, 'row' | 'x'>[]): { beacons: Geometry['beacons']; short: number } {
  const { width: pitch, height } = problem.beaconSize;
  const { reach } = problem.beaconRows!;
  // A beacon in a machine row affects only its own row: the next one is at least three channel tiles away.
  const left = geometry.machines.map(({ machine, row, x }) => {
    const { beacons = 0, width } = problem.machines[machine]!.kind;
    return beacons - geometry.beacons.filter((beacon) => beacon.row === row && beacon.x < x + width + reach && beacon.x + pitch + reach > x).length;
  });
  const runs: Run[] = [];
  const sights = new Map<number, Sight[]>();
  geometry.bands!.forEach((band, row) => {
    if (!band) return;
    const top = rowY[row]!;
    const own = geometry.machines.flatMap(({ machine, row: at, x, dy }): Sight[] => {
      const { kind } = problem.machines[machine]!;
      const y = rowY[at]! + dy;
      if (!kind.beacons || y >= top + height + reach || y + kind.height + reach <= top) return [];
      return [{ machine, lo: x - reach - pitch + 1, hi: x + kind.width + reach - 1 }];
    });
    sights.set(row, own);
    if (!own.length) return;
    const taken = [...new Set(crossings.filter((crossing) => crossing.row === row).map(({ x }) => x))].sort((a, b) => a - b);
    let from = 0;
    for (const to of [...taken, geometry.width]) {
      const count = Math.floor((to - from) / pitch);
      if (count > 0) {
        let best: Run | undefined;
        let most = -1;
        for (let x = from; x <= to - count * pitch; x++) {
          const run = { row, x, count };
          const score = own.reduce((sum, sight) => sum + Math.max(0, Math.min(left[sight.machine]!, seenIn(run, sight, pitch))), 0);
          if (score > most) [best, most] = [run, score];
        }
        runs.push(best!);
        for (const sight of own) left[sight.machine]! -= seenIn(best!, sight, pitch);
      }
      from = to + 1;
    }
  });
  const spare = (row: number, x: number) => {
    const served = sights.get(row)!.filter(({ lo, hi }) => lo <= x && x <= hi);
    if (served.some(({ machine }) => left[machine]! >= 0)) return false;
    for (const { machine } of served) left[machine]!++;
    return true;
  };
  for (const row of sights.keys()) {
    const own = runs.filter((run) => run.row === row);
    trim: for (const run of own) while (run.count) {
      if (!spare(row, run.x)) break trim;
      run.x += pitch;
      run.count--;
    }
    trim: for (const run of [...own].reverse()) while (run.count) {
      if (!spare(row, run.x + (run.count - 1) * pitch)) break trim;
      run.count--;
    }
  }
  return {
    beacons: [...geometry.beacons, ...runs.flatMap(({ row, x, count }) => Array.from({ length: count }, (_, index) => ({ row, x: x + index * pitch })))],
    short: left.reduce((sum, need) => sum + Math.max(0, need), 0)
  };
}
