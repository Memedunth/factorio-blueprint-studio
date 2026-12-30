# Row composer (`tools/row-composer`)

Searches for row-based factory layouts (see `docs/architecture.md`), records them, proves them in the game and
generates the row library used by the engine. The tool itself is not part of the web application.

## What lives in the engine

Rebuilding a blueprint from a stored placement is done by `packages/engine/src/rows`: `channel.ts` (`ChannelSolver`),
`route.ts`, `model.ts` (`buildRowProblem`), `jointRouter.ts` (class `JointRouter`), `emit.ts`, `replay.ts` (`rebuild`,
`workshopGraph`), `factory.ts` (`composeFactory`, trunk, limiters) and `exportable.ts` (the string without furnace
recipes). The tool only searches and records: `place.ts`, `joint.ts` (`searchJoint`), `partition.ts`, `workshops.ts`,
`problem.ts`, `factory.ts` (files, scenarios, a thin wrapper around the engine's `composeFactory`), `channelKernel.ts`,
`prototypes.ts` (`VANILLA_ROW_PROTOTYPES`), the CLI, the in-game test stand runners and the reports. The tool imports
engine code through deep paths, so there is a single implementation: `show`, `compose` and `ingame` produce the engine's
bytes.

In the engine, stored factories are served by the `rows` strategy (`createRowFactoryStrategy`) from
`packages/engine/src/rows/library/rowLibrary.generated.ts`. The `library` command generates this library from
`library.json` (scenario, kind `whole`/`stack`, `sha256`, in-game test record) and `placements/`:

```powershell
npm run rows:library             # rewrite the library
npm run rows:library -- --check  # only check that the file is up to date (the row-library test in CI does the same)
npm run rows:shapes              # other workshop shapes for column layouts
```

`rows:shapes` takes candidates from `candidates/`, `tests/fixtures/rows/beacon-rows.json` and `placements/`.
`--from <dir>` adds placements from another directory, `--play <games>` measures new shapes in the game
(`shape-proofs.json`).

The generator solves the scenario graph, computes the key and fingerprints, builds the factory with the engine's
TypeScript code and refuses to write if the SHA-256 of the string differs from `sha256` in `library.json`: new bytes are
never accepted silently.

## Dense factories

A dense factory is a factory laid out in several columns (`candidates/dense/`), found by the same live search as on the
site but with a much larger budget. This needs `npm run rows:wasm` and an installed game.

```powershell
npm run rows:dense -- search yellow:battery=1 red:engine-unit=1   # candidates and ASCII in .work/dense/; a smaller candidate replaces a larger one
npm run rows:dense -- search yellow:rocket-part=0.1 --copies 1,2  # a large factory is easier to build from several identical ones
npm run rows:dense -- stand [<id>…] --games 2 --warmup 24000       # in-game run; large factories need 36000 s or more and --minutes 25
npm run rows:dense -- list                                        # stored factories
npm run rows:library; npm run rows:shapes -- --play 2              # library and new workshop shapes
```

A request is `red|yellow|plain:<item>=<rate per second>[@plates]`: `plain` is red belts without modules, `@plates`
starts from ready plates and bricks. `search` options: `--budget` (search moves per run, 12,000,000 by default),
`--steps` (seed lengths, each a separate run, `8000,24000`), `--copies`, `--effort` (share of steps for the final
placement, 3), `--ratio` (largest side ratio, 4). `stand` options: `--games` (2), `--warmup` and `--measure` (game
seconds, 24000 and 600), `--minutes` (wall-clock limit, 9).

`stand` moves a candidate to `candidates/dense/` only if it reaches the planned rate in the game with the same bytes and
is not larger than the stored factory in either area or entity count. `rows:library` adds all of these factories. An
older record of the same graph stays with the `unitOnly` flag: it is no longer served, but stack and seam proofs still
depend on its workshops.

## Adding or changing a stored stack

1. `search` (and, for a stack, `compose --mouth 1`) produces a new placement in `placements/`.
2. `show --scenario <id> [--factory yes]`: 0 validator findings; review the ASCII.
3. `ingame --scenario <id> [--factory yes]`: the measured output is within 2.5% of the plan; take the SHA-256 of the
   string from the report's `job.lua`.
4. Add or fix the entry in `library.json`: `sha256` and `stand` (`itemId`, `planned`, `measured`, `tolerance`, `game`,
   `warmupTicks`, `date`, `blueprintSha256`).
5. `npm run rows:library`, then `tests/invariants/row-library.test.ts` and `row-golden.test.ts`. The same hashes are
   pinned there; changing a hash is a deliberate decision that requires a new in-game run.

Any change to `packages/engine/src/rows` that changes the output bytes requires the same: a new record and a new in-game
run.

## Commands

```powershell
npm run rows:probe -- show --scenario military-pack-red-compact
```

| Command | What it does |
|---|---|
| `search --scenario <id>` | searches for a placement; `placements/<id>.json` changes only if the blueprint has no errors and is smaller than the stored one |
| `search --scenario <id> --paths joint` | the same with joint annealing of placement and paths (`src/joint.ts`), for workshops with more than about 15 machines |
| `kernel-search --scenario <id>` | the joint annealing on the native Rust kernel, many seeds in several threads |
| `show --scenario <id>` | rebuilds the blueprint from the stored placement: ASCII and `ValidationPipeline` findings |
| `ingame --scenario <id>` | measures the same blueprint on the `tools/ingame-verify` test stand |
| `adopt --scenario <id> --file <json>` | checks a placement from `.work/rejected/` or `.work/valid/` again and stores it if it now passes |
| `report` | table next to the compact composer and an area breakdown; writes `.work/report.md` |
| `partition --scenario <id>` | automatic split into workshops next to the manual one (`src/workshops.ts`) |
| `compose --scenario <id> [--mouth 1]` | assembles one blueprint from the stored workshop placements; writes `placements/<id>.factory.json` |
| `record-channels --scenario <id>` | records the channel problems of a short TypeScript search to `parity/<id>.bin.gz` for `cargo test` |
| `record-search` | rewrites the search records in `parity/search/` |
| `bench-channels` | replays the `parity/` records in TypeScript and on the Rust kernel (WASM): median time and number of mismatches |

`<id>` is a scenario of the `tools/engine-bench` scoreboard or one of its workshops. The manual workshops
(`pu2-red-compact-d1--units`, `src/workshops.ts`) are separate blueprints without links. Workshops from the automatic
split (`src/partition.ts`) are named after the item they output, for example `pu2-red-compact-d1--electronic-circuit`;
their link ports are on the left edge. Running `npm run rows:probe` without a command prints all commands and options.

The `package.json` also has `npm run rows:starts` (starting layouts for the live search,
`rows/library/rowStarts.generated.ts`; `--search` adds factories to `candidates/starts/`, `--check` only verifies the
file).

## Two levels

- **Partition** (`partition.ts`): enumerates subsets of items that can be cut (fluids and direct insertion are never
  cut). A workshop is the nodes producing a cut item or the final product, together with everything that feeds them; a
  shared supplier is divided between consumers proportionally. A workshop gets as many copies as needed to fit in
  10–25 machines. The cost counts link belts, raw material ports, extra machines from rounding, and small or large
  workshops. Deterministic, with no item IDs in the logic.
- **Workshop ports**: links are on the left edge, each link belt being a separate net with its own share of machines;
  raw materials and the product are on the right.
- **Top level** (`factory.ts`): workshop copies are stacked, with the trunk on the left. A trunk segment runs from the
  producer's port to the consumer's port; tracks are solved by the same `ChannelSolver` rotated by 90 degrees: track 1
  is next to the workshops, and deeper tracks are reached with underground belts. All copy orders are tried and the
  smallest area wins.
- **Raw materials from a workshop's left edge** go through an underground pair from track 1, under the trunk, to the
  left column of the blueprint.
- **Demonstration**: `chemical-pack-red-compact` in `PARTITION_LIMITS_BY_SCENARIO` is split into workshops of 2–10
  machines; `show`/`ingame` with `--factory yes` use this factory, without the flag they use the whole placement.
- **Limiters** (the engine's `overdrawLimits`): a limiter for the planned flow is placed at the output of a workshop
  that could overdraw a shared item.
- **Mouth column** (`--mouth 1`): a column of underground belt mouths stands between the trunk and the workshops, so the
  workshops stay untouched and the blueprint is composite (the engine's `composition`). The validator then checks each
  workshop copy against its own plan. Without it, a recipe's plan is divided between the machines of all workshops, and
  a factory whose workshops share a recipe gets false `LANE_STARVATION` and `THROUGHPUT_*` findings.
- **Even belts**: if consumers cannot be divided between link belts within their flow, the recipe gets the smallest
  number of extra machines (`evenCount`); an intermediate net whose machines take from different belts is cut along them
  (`splitAlongLinks`).

## Joint annealing (`joint.ts`)

Greedy path selection (`route.ts`) converges to dead placements on large workshops. Here the path of every net is part
of the annealing state, next to the machine order:

- a **path** is a sequence of passes through channels, each with its own set of ports; machines of one row may be served
  from different faces, a pass can be split in two with a change of track, and a crossing through a row may use more
  than the nearest column;
- **prices instead of bans**: an extra channel segment (`--dropped`, 8–14 tracks), a consumer without flow, a net
  without a path. None of these may remain in a finished blueprint;
- **polishing**: a short annealing around a solvable layout counts the defects of the real build (no room for a power
  pole, validator errors). `--from <json>` runs only this step;
- **empty columns** (`placement.gaps`): 0–2 before a machine, room for a pole or a crossing;
- a stored placement (`joint` in `placements/*.json`) is rebuilt without searching.

The requests that find workshops of large factories:

```powershell
npm run rows:probe -- search --scenario pu2-red-compact-d1--processing-unit --paths joint --rows 5 --seed 1 --steps 250000 --dropped 14
npm run rows:probe -- search --scenario production-pack-red-compact--production-science-pack --paths joint --rows 4 --seed 33 --steps 250000 --dropped 10
npm run rows:probe -- compose --scenario pu2-red-compact-d1 --mouth 1
```

Not every seed succeeds. On an idle machine with 8 processes, `processing-unit` succeeds with 6 of 20 seeds (about 3.5
minutes each) and the science pack with 2 of 48 (about 1 minute each), so dozens of seeds are needed. A valid placement
that is not smaller than the stored one is kept in `.work/valid/`: a different topology may behave better in the game.

## Model

- **Row**: machines 3 tiles high (a row with oil processing is 5), with a beacon between each pair of machines. Every
  machine sees exactly one beacon, so all rows have the same pitch. Recipes with another beacon density are recalculated
  with `nodeAtBeaconDensity`.
- **Ports** are on fixed tracks: a short inserter takes from track 1 from the row, a long one from track 2.
- **Channel** between rows is shared by both: a belt reachable from both rows is a common supply. Crossings between
  channels go by underground belt beneath a machine row.
- **Net** of an item is one belt without splitters that visits the producers, then the consumers. Flow above a full belt
  from a port, or 90% of a lane from producers, is divided into several nets. Two intermediate items with the same
  consumers share one belt, one lane each (`--share no` turns this off).
- **Flow past a consumer**: if there are producers further downstream, the queue does not reach the consumer, so three
  times more than it takes must flow past it. This rule comes from in-game measurement. A record can relax it with the
  `passing` field (`PASSING_SHARES` in `src/problem.ts`) if the downstream machines have spare capacity; such a workshop
  is accepted only by an in-game run at the full planned rate.
- **Direct insertion** is used where an ingredient does not fit into one fast inserter (cable into green circuit).
- **Fluids** use real pipes with branches and underground pairs. **Power poles** go in free tiles; if there is no room,
  the blueprint is rejected.
- **Channel problem** (`channel.ts`) is solved by full backtracking from the lower bound, so the number of tracks is
  minimal for the given segments. The order of rows and machines is found by annealing (`place.ts`) and is heuristic.

## Test campaign (`src/gate/campaign.ts`)

`npm run rows:probe -- campaign` proves in the game the shapes that the strategy serves: every library unit used by the
planner, with every number of copies from 1 to what is needed for 8/s (processing units: 10/s), at the highest (k·r)
and lowest ((k − 1)·r + 0.001) load, oil shapes also at the middle load, plus mixes at their exact rates. Blueprints are
built by the strategy's own path; a dense composition is used when it is smaller than the proven one or there is no
proof yet. The lowest load of a single copy is 0.25/s. `verifiedRows` records do not cover loads (marked `*` in the
table): the campaign writes them itself, so a run skips only what is already in the journal. The full validator checks
the re-stamped blueprint before the game starts.

- `--dry yes` prints only the matrix (`.work/campaign/matrix.md`, `matrix.json`); `--jobs N` sets parallel runs,
  `--only <regex>` filters by ID.
- Results are one line per run in `.work/campaign/results.jsonl`. A repeated launch skips runs (ID, SHA-256, stand
  fingerprint) that already have a verdict, including failures; stand crashes are run again. The fingerprint is a hash of
  `control.lua`, `job.ts`, `report.ts` and `ingame.ts`: after they change, old verdicts no longer count. A line also has
  both halves of the measurement, report caveats, catalog differences and the number of electric networks; run
  directories are `runs/<dir field>`.
- `--control yes` runs three copies at the full planned rate where the last one gets 6% less raw material: the total
  stays within tolerance, but the verdict must be FAIL (separate directory `.work/campaign-control`; exit code 0 when
  all of them fail).
- `npm run rows:probe -- verified` writes `packages/engine/src/rows/library/verifiedRows.ts` from the journal: the
  proofs on which the strategy serves blueprints. The file is replaced as a whole; the command refuses if any run of the
  current matrix is missing, is not `ok`, did not reach a steady state or used another stand. `--check` only verifies
  the file.
- `npm run rows:probe -- rejudge --dir <ingame directory>` re-judges old `job.lua` and `result.json` files port by port,
  without the game.

### Independence of stacked copies

`npm run rows:probe -- copies [--dir campaign]` (`src/gate/independence.ts`) checks that copies in the stacks of a
finished campaign do not affect each other. It only reads and does not start the game: it verifies the SHA-256 of the
matrix, journal, `job.lua` and composition, assigns ports to copies, and compares equal copies with each other and with
the workshop running alone. The report is `.work/independence/<dir>.json`; exit code 1 if any check fails. The exact
criterion is documented in the header of `independence.ts`. In short:

- the measure is the cumulative output difference of two equal copies over 30 s windows, relative to the plan of one
  copy;
- of two equal copies, one must not fail its port while the other passes;
- within one run the difference must not exceed 1.25%;
- copies with the same workshop, level, entities and position within a 32×32 chunk (`places.ts`) must match in every
  window of every port from game start, across all clean runs;
- the difference of a pair must also stay within the variation that each of the two series shows against itself shifted
  by 1–20 windows.

Options:

- `--control yes` checks the main campaign together with `.work/campaign-control`: exit code 0 only if in every run the
  last copy failed and the others matched the single workshop in every shared window.
- `--set p1b` checks the p1b set (`.work/p1b`) together with the main campaign and five starved-copy controls. Each run
  is judged against the expectation written into the matrix before measurement. Exit code 0 only if every clean run
  passed and every coupled run was detected; the report says "coupling detected" or "MISSED" for each. A run without a
  game result is "not measured". `--detail yes` prints a line per run.

Two extra campaign sets test the criterion itself, not the strategy, and never go into `verifiedRows`:

- `campaign --set p1b [--dry yes]` (`src/gate/p1b.ts`, `.work/p1b`): single workshops at the levels of the stack and mix
  copies, placed where stack copies stand relative to the chunk; the same stacks shifted by 5 and 13 tiles (an empty
  wooden chest below the blueprint shifts it, `src/gate/edits.ts`); deliberate couplings and their passive twins. The
  exit code reflects only runs without a verdict: a stand failure here is input for `copies`.
- `campaign --set p1c` (`src/gate/p1c.ts`, `.work/p1c`): homogeneous and mixed seams, controls with added entities only,
  and single reference workshops at the exact position and level of every copy. The game runs only for the matrix
  recorded in `sets/p1c-predictions.json`.
  - `npm run rows:probe -- p1c --dry yes [--write yes]` is the dry run: stand jobs for every blueprint, positions of all
    copies and references, static checks and predictions per copy with the SHA-256 of the matrix. `--write yes` writes
    the predictions file, otherwise it is only compared.
  - `npm run rows:probe -- p1c [--detail yes]` is the judge (`src/gate/p1cJudge.ts`). It recomputes the predictions and
    requires them byte for byte, pins the game version and build, and exits 0 only if every component of every run
    matches the prediction.

Static checks run without the game: `src/gate/couplings.ts` finds belts, splitters, underground pairs, pipes,
inserters, beacons and control wires that cross a copy boundary (copper wire and pole coverage are counted separately as
a shared electric network), and `src/gate/structure.ts` applies the stricter rules on the exact bytes (tests:
`tests/invariants/row-structure.test.ts`, `row-seam-judge.test.ts`).

`npm run rows:probe -- seams [--check]` handles the proven seams in `sets/proven-seams.json`.

### Gate requests

```powershell
npm run rows:gate [-- --refresh-baseline] [--only <id>] [--jobs 6]
npm run rows:probe -- copies-ingame --case <id>|all [--warmup-ticks N] [--dry yes]
```

`rows:gate` runs a fixed set of requests against stored workshop copies and writes reports to `.work/gate/`; the baseline
is cached in `gate/baseline.json`. `copies-ingame` runs one of those cases (`--case`) or any matching request
(`--request <id>`) in Factorio with supply according to the plan and a verdict per port; `--dry yes` only assembles and
validates.

## Rust kernel (`crates/rows`)

The channel problem (`ChannelSolver`) is also implemented in `crates/rows`: the same enumeration in the same order, so
the answers and placements are identical. The search uses the kernel if it is built, otherwise TypeScript;
`--kernel ts|rust` selects explicitly. The segment key and pool numbering stay in TypeScript (`src/channelKernel.ts`).

```powershell
npm run rows:wasm
npm run rows:probe -- bench-channels
```

`rows:wasm` needs `rustup target add wasm32-unknown-unknown` and `wasm-bindgen` 0.2.100 (as for `kernel:wasm`).
Parity: `cargo test -p fbs-rows` replays the `parity/*.bin.gz` records and requires every answer to match (number of
tracks, track of each segment, "unsolvable", node limit). `tests/invariants/row-channel-kernel.test.ts` checks the same
records against `channel.ts` and, if WASM is built, also the search result with both kernels. If `channel.ts` changes,
re-record with `record-channels`.

### Full search on the kernel

`crates/rows` also implements the whole workshop search: placement, paths, channels, poles and annealing (`search.rs`).
The same seed gives the same layout as `src/joint.ts` and `src/place.ts`, because annealing uses its own logarithm and
exponent (`rows/plainMath.ts`).

```powershell
npm run rows:probe -- kernel-search --scenario pu2-red-compact-d1--processing-unit --rows 5-6 --seeds 1-32 --threads 6
npm run rows:probe -- record-search   # parity/search/ records after changing the router, poles or annealing
npm run rows:web                      # the same kernel for the browser, apps/web/wasm/fbs_rows*
```

`kernel-search` uses the native build, checks the results with the validator and leaves valid ones in `.work/valid/`; it
does not change stored placements (use `adopt`). From code, use `searchRowsOnKernel`
(`packages/engine/src/rows/searchKernel.ts`) or `kernelSearchJoint` (`src/searchKernel.ts`), which has the signature of
`searchJoint`. The kernel knows poles and blueprints but not the validator. A failed search almost always ends with a
dense layout that has one segment without room. `repair` (8 rounds by default, 0 in `searchJoint` itself) reheats it
with more expensive defects, giving up to twice as many solvable seeds in the same time.

`--span <width>` is the width of the stack the workshop will go into. The stack area is the widest workshop times the sum
of heights, so a narrow workshop with the smallest own area does not reduce it: `production-science-pack` at 25×32 packs
as 37×22 for a width of 42.

`candidates/` holds workshops and factory orders (`*.factory.json`) found this way. Not all of them have been run in the
game. To check or adopt a factory, copy its files to `placements/` and run `ingame --scenario <id> --factory yes`.

Parity: `crates/rows/tests/search_parity.rs` and `tests/invariants/row-search-kernel.test.ts`.

## Search and machine resources

A search loads a CPU core for minutes, so it has safeguards (`src/guard.ts`):

- `--jobs <n>`: how many search processes run at once, **2** by default. An extra process exits with code 2, even if
  started separately from a shell;
- `--minutes <n>`: time limit per scenario, 60 by default. After it, the search returns the best found;
- the process priority is low; the search does not start if less than 4 GB of memory is free;
- the Node heap is limited to 640 MB (`package.json`; `library` and `shapes` use 1,024 MB). Peak process memory on
  `chemical-pack-red-compact` is 731 MB.

`--seed 1-6` and `--rows 4-6` are tried one after another in one process. The same seed without a time cutoff gives the
same placement. A search cut off by time depends on the machine speed, so the placement itself is stored, not the
request.
