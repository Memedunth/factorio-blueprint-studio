import { newRow, rowRatePerSecond, type TargetRow } from '../../form/factoryForm';
import { targetsRailRequest, type RailRequest, type RailTarget } from './request';

/** A number without the tail of binary rounding: 1/60·60 → 1. */
const tidy = (value: number) => String(Number(value.toPrecision(12)));

export const rowsOf = (targets: readonly RailTarget[]): TargetRow[] => targets.map(({ itemId, ratePerSecond, unit }) =>
  unit === 'minute' ? newRow(itemId, tidy(ratePerSecond * 60), 'minute') : newRow(itemId, tidy(ratePerSecond)));

/** An empty or wrong rate field gives 0: the engine answers `RAIL_RATE`, and the form keeps the player's text. */
export const targetsOf = (rows: readonly TargetRow[]): RailTarget[] => rows.map((row) => {
  const rate = rowRatePerSecond(row);
  return { itemId: row.itemId, ratePerSecond: Number.isFinite(rate) ? rate : 0, ...(row.unit === 'minute' && { unit: 'minute' as const }) };
});

/**
 * A city block request with the same targets and belt as the main bus form; roads, blocks and finish stay from the previous
 * request. Workshops the player described themselves are not targets: such a request does not change.
 */
export function cityRequest(rows: readonly TargetRow[], beltTier: RailRequest['beltTier'], previous: RailRequest | undefined): RailRequest {
  if (previous && !previous.targets) return previous;
  return { ...(previous ?? targetsRailRequest()), ...(rows.length && { targets: targetsOf(rows) }), beltTier };
}
