import type { CardinalDir, PlacedEntity } from '@fbs/ir';

/** A belt that leaves a column eastwards: along row `ty` as far as the tile before `toX`. */
export interface BusTap {
  ty: number;
  toX: number;
}

/** One material of the bus: a belt that runs south from row `fromY` to its last tap. */
export interface BusColumn {
  /** The belt; the tile east of it is for splitters. */
  tx: number;
  fromY: number;
  taps: BusTap[];
}

/** Columns from one belt of the bus to the next. */
export const busPitch = 2;

export interface BusParts {
  beltId: string;
  undergroundId: string;
  splitterId: string;
  /** Free tiles between the ends of an underground belt. */
  undergroundSpan: number;
}

type Put = (entity: Omit<PlacedEntity, 'id'>) => unknown;

/**
 * Draws the bus. A splitter sends half of a column into a tap and the rest further south, and a tap that is backed up leaves
 * everything to the others; the last tap takes the column itself. Where a tap runs east, the columns in its way are
 * underground. Nothing is side-loaded and no belt carries two materials.
 *
 * Returns why the columns cannot pass each other, if they cannot: the caller keeps its taps far enough apart.
 */
export function layBus(put: Put, columns: readonly BusColumn[], { beltId, undergroundId, splitterId, undergroundSpan }: BusParts): string | undefined {
  const belt = (tx: number, ty: number, dir: CardinalDir) => put({ prototypeId: beltId, tx, ty, dir });
  const runs = columns.flatMap(({ tx, taps }) => taps.map(({ ty }) => ({ tx, ty })));
  for (const { tx, fromY, taps } of columns) {
    const own = [...taps].sort((a, b) => a.ty - b.ty);
    const last = own.at(-1);
    if (!last) return `the belt in column ${tx} leads nowhere`;
    const rows = new Map<number, 'split' | 'tap' | 'enter' | 'under' | 'leave'>();
    let clash = false;
    const claim = (ty: number, use: 'split' | 'tap' | 'enter' | 'under' | 'leave') => {
      if (rows.has(ty) || ty < fromY || ty > last.ty) clash = true;
      rows.set(ty, use);
    };
    for (const { ty } of own) {
      claim(ty, 'tap');
      if (ty !== last.ty) claim(ty - 1, 'split');
    }
    const crossed = [...new Set(runs.filter((run) => run.tx < tx && run.ty > fromY && run.ty < last.ty).map(({ ty }) => ty))].sort((a, b) => a - b);
    for (let from = 0; from < crossed.length;) {
      let to = from;
      // No room to come up between two runs that are this close.
      while (to + 1 < crossed.length && crossed[to + 1]! - crossed[to]! <= 2) to++;
      const [enter, leave] = [crossed[from]! - 1, crossed[to]! + 1];
      if (leave - enter - 1 > undergroundSpan) return `${leave - enter - 1} tiles are too far for the ${undergroundId}`;
      claim(enter, 'enter');
      for (let ty = enter + 1; ty < leave; ty++) claim(ty, 'under');
      claim(leave, 'leave');
      from = to + 1;
    }
    if (clash) return `the belt in column ${tx} has no room between its taps`;
    for (let ty = fromY; ty <= last.ty; ty++) {
      const use = rows.get(ty);
      if (use === 'under') continue;
      if (use === 'split') put({ prototypeId: splitterId, tx, ty, dir: 'S' });
      else if (use === 'enter' || use === 'leave') put({ prototypeId: undergroundId, tx, ty, dir: 'S', undergroundType: use === 'enter' ? 'input' : 'output' });
      else belt(tx, ty, ty === last.ty ? 'E' : 'S');
    }
    for (const { ty, toX } of own) for (let x = tx + 1; x < toX; x++) belt(x, ty, 'E');
  }
  return undefined;
}
