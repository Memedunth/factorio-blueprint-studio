# Rail junction search and verification

The tool finds signals for rail junctions, checks them in the real Factorio 2.1.25 and writes the engine library
`packages/engine/src/railway/junctionDesigns.ts`. It is not part of the site's runtime.

## How it works

1. **Track** (`buildJunctionTrack`) is built from parameters: kind, driving side, spacing between tracks, shape of the
   turn across oncoming traffic (`listFarTurns`). Left-hand driving is a mirrored track with new signals: a signal
   applies to trains that have it on their right, so the signals themselves cannot be mirrored.
2. **Signal slots** (`listSignalSlots`) are only those the game accepts (fixtures `rail-signal-clearance`,
   `signal-places`).
3. **Search** (`searchRailSignals`) picks signals by a flow model. All signals except the last one on a route are chain
   signals, so a train never stops across another track, whatever the choice. It runs on the `crates/railway` kernel
   (WASM), or in TypeScript with the same answer.
4. **Analysis** (`analyseRailTraffic`, `RailSignallingRule`): can a train stop across another path, how many trains can
   deadlock each other, how much free track is needed past the exits. The limits of the analysis are described next to
   the function.
5. **In-game test stand** (`tools/ingame-verify/src/railTraffic.ts`): train traffic in the game.

The flow model is approximate: it ranks candidates, and the game decides.

## Commands

`npm run rail:wasm` builds the search kernel (Rust, target `wasm32-unknown-unknown`, `wasm-bindgen` 0.2.100). Then
`npm run rail:junctions -- …`:

| Command | What it does |
|---|---|
| `search --kind cross --drive left` | Enumerates shapes and signals, writes `.work/candidates/` |
| `stand --candidates cross-left-g4 --top 5 --minutes 5` | Selects among found candidates in the game |
| `stand --minutes 120 --save bench-120m` | Throughput by traffic sets for `results/designs.json` |
| `stand --minutes 1000 --set 1 --save bench-1000m` | Long run |
| `stand --minutes 30 --set 1 --train 1-1,1-2,1-4 --fuel coal --save trains` | Shorter trains on coal |
| `closure --save closure` | Closes each exit for 10 minutes: no train stands inside, traffic recovers |
| `control --save control` | Deliberately wrong signals: the game must agree with the analysis |
| `stations --save stations` | Stations disappear while trains are on their way |
| `network --train 2-4 [--ring] [--remove-stops] [--trains 60]` | A 2×2 square; by default as many trains as cannot deadlock each other |
| `waiting --save waiting` | Stackers, depots and passing sidings: closed exit, stops visited, overtaking |
| `crossings --train 1-1 --fuel coal --minutes 100 --save crossings [--kind wide,overpass] [--search 4]` | City block crossing kinds side by side: even traffic and traffic where 8 of 10 trains go straight; `--search` searches for signals |
| `previews` | Writes crossing pictures for the site form (`apps/web/src/kinds/rail/crossingPreviews.ts`) |
| `city --field 3x3 --pitch 100 --train 2-4 [--turns all] [--trains any]` | A city block field: trains press on all open ends of the field |
| `city-stations --field 3x3 --pitch 64 --train 1-2` | One cell blueprint pasted into every slot separately: losses, signals, electric network, then trips between stations of closed blocks |
| `balance [--case solid,fluid] --save` | Train balance: the engine's stations, fuel and schedules on a 3×3 block field, with the planned number of trains and one fewer, then fields short of parking places without and with a train limit |
| `library` | Writes the engine library if all runs passed with exactly these blueprints |

`npm run rail:trips` measures trips on straight track for `results/train-trips.json`, against which `createTrainMotion`
is checked.

`npm run rail:bench` compares the time of TypeScript, WASM and the native kernel, `npm run rail:parity:record` rewrites
the parity cases for `cargo test`.

On an i9-13900HX, 8–10 games at once give about 18,000–20,000 ticks/s in total: 1000 game minutes for all ten junctions
take half an hour.

## City block frame

`buildCityBlockCell` produces a cell: a junction in the lower left corner, two paired tracks from it (right and up),
approach tracks and power poles. The other two sides of the block are provided by the neighbours, so rails and signals
are not duplicated, and `n`×`m` closed blocks need `(n + 1)`×`(m + 1)` cells.

The default is `turns: 'ringless'`: one direction (east for RHD, north for LHD) can only be entered going straight. A
ring needs turns in all four directions, so trains cannot deadlock each other in any number, provided the stations past
`station-out` free up. With `turns: 'all'` the number of trains is limited by `analyseRailTraffic(…).deadlock`.

## Measurement conditions

A 2-4 train on nuclear fuel, full braking research, a queue at every entry. The traffic sets are the same as on the
community test stand (the Testbenchcontrols mod, FAQ): 1 is equal shares; 2 is 45% straight, 45% across oncoming
traffic, 10% near turn; 3 is 90% across oncoming traffic, 5% each for the rest. The sum of trains per minute rewards
imbalance between entries, so the slowest entry is recorded next to it.

A diverging junction forms no queue: the number shows the limit of the single track before it.

## Comparison with the community

Two community junctions were measured on this stand (`results/calibration.json`): set 1 gives 8–11% less than the
published figures. The blueprints themselves are not in the repository: they state no licence.
