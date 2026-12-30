import type { StationLoad } from './stationSiding.js';

export interface StationBufferPlan {
  /** Lateness beyond the normal interval between full trains. */
  readonly delaySeconds: number;
  /** Extra stock at an unloading station, or extra free space at a loading station. */
  readonly reserve: number;
  /** Capacity for a full train and the reserve, in items or fluid units. */
  readonly required: number;
  readonly shortfall: number;
  /** Additional time available if the chests or tanks have been primed for it. */
  readonly maxDelaySeconds: number;
}

type StationBufferInput = Pick<StationLoad, 'buffer' | 'perTrain'> & {
  readonly ratePerSecond: number;
  readonly isFluid: boolean;
};

/** Storage alone. The schedule must still deliver the average flow and restore the reserve after a delay. */
export function planStationBuffer(
  { buffer, perTrain, ratePerSecond, isFluid }: StationBufferInput, delaySeconds = 0
): StationBufferPlan {
  if (!Number.isFinite(delaySeconds) || delaySeconds < 0) throw new RangeError('Expected a finite non-negative train delay');
  if (!Number.isFinite(ratePerSecond) || ratePerSecond <= 0) throw new RangeError('Expected a finite positive station rate');
  if (!Number.isFinite(buffer) || buffer < 0 || !Number.isFinite(perTrain) || perTrain <= 0
    || (!isFluid && (!Number.isSafeInteger(buffer) || !Number.isSafeInteger(perTrain)))) {
    throw new RangeError('Invalid station capacity or train load');
  }
  const extra = ratePerSecond * delaySeconds;
  // A rate summed from several ports can put an exact count just above an integer or tank limit.
  const boundary = isFluid ? Math.max(0, buffer - perTrain) : Math.round(extra);
  const atBoundary = Math.abs(extra - boundary) <= extra * Number.EPSILON * 4;
  const reserve = atBoundary ? boundary : (isFluid ? extra : Math.ceil(extra));
  const required = perTrain + reserve;
  const maxDelaySeconds = Math.max(0, buffer - perTrain) / ratePerSecond;
  if (!Number.isFinite(extra) || !Number.isFinite(required) || !Number.isFinite(maxDelaySeconds) || (!isFluid && !Number.isSafeInteger(required))) {
    throw new RangeError('Station buffer plan exceeds the numeric range');
  }
  return { delaySeconds, reserve, required, shortfall: Math.max(0, required - buffer), maxDelaySeconds };
}
