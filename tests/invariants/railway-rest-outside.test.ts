import { describe, expect, it } from 'vitest';
import type { ModuleStation, TrainFlow } from '@fbs/engine';
import { restOutside } from '../../packages/engine/src/railway/networkRoutes.js';
import { limitedField } from '../support/denseField';

/** Trains that take a product out of a dense field stay outside until a decent load is waiting for them (`restOutside`). */
const CARGO = 4000;
const stopOf = (station: string, ratePerSecond: number, buffer = 8000) => ({ station, mode: 'load', ratePerSecond, buffer, perTrain: CARGO, standSeconds: 40 }) as ModuleStation;
const flowOf = (from: string, ratePerSecond: number, more: Partial<TrainFlow> = {}) => ({
  id: from, from: { station: from }, to: { station: `outside ${from}` }, trains: 1, roundSeconds: 120, cargoPerTrip: CARGO, ratePerSecond, ...more
}) as TrainFlow;
const rest = (flows: readonly TrainFlow[], stops: readonly ModuleStation[]) => restOutside(flows, new Map(stops.map((stop) => [stop.station, [stop]])));

describe('rest of a train outside the workshops', () => {
  it('ends before half a wagon or half the store is there, and after ten minutes at most', () => {
    for (const [ratePerSecond, buffer] of [[1, 8000], [4, 8000], [10, 8000], [10, 2000], [0.1, 8000]] as const) {
      const [flow] = rest([flowOf('A', ratePerSecond)], [stopOf('A', ratePerSecond, buffer)]);
      expect(flow!.restSeconds ?? 0).toBeLessThan(600);
      expect(flow!.roundSeconds * ratePerSecond).toBeLessThanOrEqual(Math.max(120 * ratePerSecond, Math.min(CARGO, buffer) / 2 + ratePerSecond));
    }
  });

  it('is none for a busy train, several trains, a tour or a train to another workshop', () => {
    const busy = flowOf('A', 40);
    const several = flowOf('A', 1, { trains: 2 });
    const tour = flowOf('A', 1, { deliveries: [] as unknown as NonNullable<TrainFlow['deliveries']> });
    const inner = flowOf('A', 1, { to: { station: 'B' } as TrainFlow['to'] });
    for (const flow of [busy, several, tour, inner]) expect(rest([flow], [stopOf('A', flow.ratePerSecond), stopOf('B', 1)])).toEqual([flow]);
  });

  it('differs between the trains of a field: with the same one they met at one junction every round', () => {
    const names = ['A', 'B', 'C', 'D'];
    const rests = rest(names.map((name) => flowOf(name, 1)), names.map((name) => stopOf(name, 1))).map(({ restSeconds }) => restSeconds);
    expect(new Set(rests).size).toBe(names.length);
    expect(rests).toEqual([...rests].sort((a, b) => b! - a!));
  });

  it('stands in the schedule of the train at its outside stop, beside the condition that empties it', { timeout: 90_000 }, async () => {
    const { network } = await limitedField('logistic-science-pack');
    const resting = network!.balance.flows.filter(({ restSeconds }) => restSeconds);
    expect(resting.map(({ from }) => from.station)).toEqual(['Workshop logistic-science-pack logistic-science-pack load']);
    const [{ schedule, to, restSeconds }] = resting as [TrainFlow];
    const [empty, ...others] = schedule.find(({ station }) => station === to.station)!.waitConditions!;
    expect(empty!.type).toBe('empty');
    expect(others).toContainEqual({ type: 'time', compareType: 'and', ticks: 60 * restSeconds! });
  });
});
