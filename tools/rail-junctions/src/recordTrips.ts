import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { runTrainTrips, type TrainTripRun } from '../../ingame-verify/src/trainTrips.js';
import { RESULTS } from './stand.js';

/** `npm run rail:trips`: trips on straight track in the game for `results/train-trips.json`, the truth for `createTrainMotion`. */
const CONSISTS = [[1, 1, 0], [1, 2, 0], [1, 4, 0], [2, 4, 0], [1, 2, 1]] as const;
const rows: string[] = [];
for (const bonus of [0, 1]) {
  const runs: TrainTripRun[] = CONSISTS.flatMap(([front, wagons, rear]) => ['coal', 'solid-fuel', 'nuclear-fuel'].flatMap((fuel) => (
    [60, 200, 600, 1200].map((distance) => ({
      front, wagons, rear, wagon: 'cargo-wagon', fuel, fuelCount: fuel === 'nuclear-fuel' ? 1 : 50, distance, trace: false
    })))));
  const result = await runTrainTrips(`bonus-${bonus}`, runs, bonus);
  result.runs.forEach(({ ticks, burnedMJ }, index) => {
    const { front, wagons, rear, fuel, distance } = runs[index]!;
    if (ticks === undefined || burnedMJ === undefined) throw new Error(`No arrival: ${JSON.stringify(runs[index])}`);
    rows.push(JSON.stringify({ factorioVersion: result.factorioVersion, front, wagons, rear, fuel, bonus, distance, ticks, burnedMJ: Number(burnedMJ.toFixed(3)) }));
  });
}
writeFileSync(path.join(RESULTS, 'train-trips.json'), `[\n ${rows.join(',\n ')}\n]\n`);
console.log(`${rows.length} trips`);
