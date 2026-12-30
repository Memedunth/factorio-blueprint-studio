/**
 * Rate intervals, units/s (bounds excluded), where the main path keeps the old composer's blueprint although rows have a
 * proof and a smaller area: there they give over 15 % extra entities. The excess machine filter does not see this: the
 * old composer swings between 3,600 and 11,900 entities at neighbouring rates. The bounds are adjacent measurement points
 * taken every 0.02/s over 0.25–3.5/s, where rows stay within 15 %. Neither the improver nor the fallback is affected.
 */
export const composerRates: Readonly<Record<string, ReadonlyArray<readonly [above: number, below: number]>>> = {
  'pu0.25-yellow-compact': [[0.64, 0.7], [0.74, 0.82], [0.86, 0.94], [1.12, 1.26], [1.36, 1.52]]
};
