# In-game test stand

`ValidationPipeline` checks a blueprint against a model written by the same people who wrote the generator. This stand is a second, independent source of truth: it builds the generated blueprint in real Factorio (headless) and measures what it actually produces.

The stand only measures. It is not part of `npm test`, because it needs the game and takes long. The workflow
[`ingame.yml`](../../.github/workflows/ingame.yml) runs a part of it once a week and on request.

## Running

```bash
npm run verify:ingame                                   # all default scenarios
npm run verify:ingame -- --scenario iron-plate-30       # one scenario; the flag can be repeated
npm run verify:ingame -- --list                         # list the scenarios
npm run verify:ingame -- --scenario chemical-science-pack-compact --compose off  # without channels from routes and without placement search
npm run verify:ingame -- --scenario iron-plate-30 --supply planned --block-outputs 36000  # modes (see below)
npm run verify:ingame -- --help                         # all options
```

**You do not need to own the game.** On Linux (x86-64) the free headless server from factorio.com is enough, with *Space Age*:

```bash
npm run verify:get-server       # 60 MB into tools/ingame-verify/.server, checked against the hash on factorio.com
```

The stand finds the game by itself: through the Steam registry on Windows and in the usual Steam folders on Linux and macOS. For any other location set `FACTORIO_PATH` to `factorio.exe` or to the installation folder.

Exit code: `0` — every scenario delivered its planned rate; `1` — there is a shortfall or a blueprint did not build in the game; `2` — the stand could not do its job (game not found, the engine generated no blueprint, the game crashed or exceeded the time limit).

Each scenario gets its own folder `tools/ingame-verify/.work/<scenario>/` (with modes, `<scenario>+<modes>`). It is the game's data folder for that run, so your saves, mods and settings are neither read nor changed. It also holds `factorio-stdout.log`, the game's raw result `script-output/fbs-ingame-verify/result.json` and the parsed `report.json`. The summary of the last run is in `.work/report.txt` (the same text as printed) and `.work/report.json` (data).

The stand prints its reports in Ukrainian. The labels quoted below are the ones it prints.

## Other stands

- `npm run verify:fluid-stations` — fluid wagon stations: imports 24 stations and 12 closed loops in which a scheduled train carries fluid between two stations. Checks the volume of each trip, that every pump takes part, and the stop time against `fluidStationPlan`.
- `npm run verify:resource -- <kind>` — mining sites and power plants of one kind: `iron-ore`, `copper-ore`, `coal`, `uranium-ore`, `crude-oil`, `steam`, `solar`, `nuclear`. These are the `mining-*` and `power-*` scenarios (same as `--resource <kind>`) together with a negative control `*-control`: the blueprint without 10 % of its drills, pumpjacks, generators or panels, which must fall short. A control that passes fails the run.
- `npm run verify:resource-stations` — "resource + station" modules: iron and copper ore, oil, water and a steam station. 20 imports (four rotations), then a scheduled train makes at least 4 trips on a closed track. Checks full wagons, the site's rate and the removal rate against the plan, and for the station the power from coal delivered by the train alone. Two controls: a site without 10 % of its drills, and a station without a train.
- `npm run verify:station-modules -- [names] [--hours 1]` — a workshop inside a closed city block. A 3×3 field and the module are pasted as separate blueprints; scheduled trains bring raw materials and take the product away from stations in neighbouring blocks. The script only fills the provider chests and empties the requester chests. Checks import losses, a single electric network, output against the plan by the game's statistics, how much product the trains carried, stops on the main track and that chests stay level.
- `npm run verify:malls` — malls: every list of the site and all items its form lists but two slow ones. Keeps every lane full at the ports and compares when each chest reaches its limit with the calculated time; looks for foreign items in the chests; then empties all chests and waits again. Two malls on robots get the robots the calculation names, `--researched` with all robot research; `--only=` picks cases. About a minute per hour of game time; `-- --dry` builds and checks the blueprints only.
- `npm run verify:map-fields [-- --seeds 123456,7919]` — pumpjacks and drills of the Map page: the game makes the real map of the seed, the string of the page goes to its place, and the stand checks the place of every building, the rate and foreign ore.
- `npm run verify:upgrades` — the upgrade in place: 12 factories of slow parts as they are, with the largest useful upgrade and with the smallest one for half as much again, all against the rate that the Analysis page states.
- The scenarios `balancers-<yellow|red|blue>-<full|single|part|sets>` — every balancer with all inputs full, with one, with half of the belts, and the designs for any belts with the sets that were hardest for a model of single items (`fixtures/balancer-sets.json`).

## Space Age

`npx vite-node tools/ingame-verify/src/spaceAge.ts -- measure [id…]` is the Space Age stand. It enables the built-in `space-age`, `quality`, `recycler` and `elevated-rails` mods plus a stand mod without lightning (`lua/neutral-mod`). HiGHS plans the request on the Space Age catalog with `surfaceId`, as the website does. Each block of the book is a separate run on its planet's surface (`lua/planet.lua` wraps the unchanged `control.lua` and links the surface to the planet), with planned supply. Besides output, it compares machine productivity with the plan, checks the recipe of every machine (the game silently drops a recipe whose surface condition does not hold) and the surface's planet.

`-- env` prints the planet environments, `-- rows` finds the limit of one row of foundries, `-- recycler` probes the recycler.

When a blueprint's description has a `Seed per …` line (a Kovarex loop), `verify:ingame` puts that seed into the machines on the first tick (`src/startSeeds.ts`; `lua/startSeeds.lua` wraps the unchanged `control.lua`). The amount placed is written to `script-output/start-seeds.json`. Such a loop first fills its own stock, so the warm-up has to be long: red `uranium-235` 1/s needs up to two hours of game time.

## Arbitrary requests

```bash
FBS_GAME_SLOTS=6 npm run verify:requests -- tools/ingame-verify/fixtures/requests-proof.json --slots 4
npm run verify:requests -- requests.json --quick      # a screening run of about 45 min of game time
npm run verify:requests -- requests.json --no-game    # generation only: size, time, errors
npm run verify:requests -- requests.json --full-belts         # inputs take what they can, not exactly the plan
npm run verify:requests -- requests.json --block-outputs 60   # closes all outputs for an hour, then the factory has to come back
npm run verify:requests -- requests.json --take 50            # the player takes half of what was planned
```

The file is an array of `{ id, gameVersion: "vanilla" | "space-age", surface?, intent, planner?, reseedSec? }`. `intent` is either a full `ProductionIntent` or the shorthand `{ item, ratePerSecond, layout?, belt?, machines?, modules?, beaconDensity?, profile?, supplied? }` that the website form builds: an omitted field takes the form's default (`modular`, `yellow`, no modules), and in Space Age the surface's machines. See `fixtures/requests-proof.json`.

Blueprints are generated by the website's code (`apps/web/src/generation/runEngine.ts`: row strategy, Rust kernels, HiGHS for Space Age), one process per request. Supply follows the plan. A fluid that an offshore pump draws on that planet (heavy oil on Fulgora, lava on Vulcanus, water) is taken without limit by the input, as a player would, and uneven intake of it does not spoil the verdict. The seed comes from the blueprint description; a book runs in one game. Aquilo is measured by `aquilo.lua`, the space platform by `platformStand.lua`, everything else by the unchanged `control.lua`. An error in one request does not stop the others. `--slots` is how many games this run keeps running at once, `FBS_GAME_SLOTS` is the limit for the whole machine; a game does not start without 4 GB of free memory.

| Verdict | Meaning |
|---|---|
| `OK` | flows settled and no product is behind the plan by more than 2.5 % (or one recipe batch); a surplus does not spoil the verdict and shows in Δ |
| `SHORT` | a steady shortfall, or a product port delivers a foreign item |
| `DEAD` | below 5 % of the plan, or the run was stopped: the machines made no product for 30 min of game time (`--quick`) or 90 min |
| `NOT_SETTLED` | flows did not settle before the warm-up limit; the deviation in the table is only indicative |
| `NOT_BUILT` | the engine refused, or the game did not place the blueprint as described |
| `ERROR` | a bad entry, or an engine or game failure |

Products are the targets of the request and whatever one block of a book makes for another. By-product outputs (seeds, sand) do not decide the verdict; their shortfalls are listed in `notes`. For a fluid, what the machines made is counted too: the port only hands out what exceeds half of the pipe segment. For a failed request the table names the first starved machine group: it is behind the plan while the suppliers of its ingredients are not.

The last two modes find factories that stop for good when a by-product has no way out: with everything taken they look healthy. These options work on every surface but Aquilo and the space platform. A slow start can look like a stop too: `FBS_SILENT_MIN=600` waits longer for the first product.

`--quick` only screens: a slow factory may not settle within 45 min, and a Gleba factory may die later. Proof needs a full run. Settling is not checked on Aquilo or on the platform, where the warm-up is fixed.

The Aquilo stand does what the blueprint description asks: it puts the stated amount of fuel into each heating tower (`Prime each heating tower with N ×`) and seeds looping machines (Kovarex) once at the start; with a seed the warm-up is longer. A rocket silo hands out no product: the stand counts the parts made and launches finished rockets.

Results go to `.work/requests/<file>[-quick].md` and `.json`; each request's report is `report.txt` in its `workDir`.

## Shared modules for custom stands

`lua/stand.lua` (in a scenario, `require("stand")`) and `src/stand.ts` hold everything common to stands with their own Lua scenario: blueprint import with the correct rail revival order, resources under drills and water behind pumps, blueprint offset in the world, electric networks, power, a train at a stop, writing the result; in TypeScript, launching the game, checking import losses and laying a closed track. `fluidStationVerify`, `railGeometryVerify` and `resourceStation` are built on them.

`lua/control.lua` deliberately keeps its own copies of these functions: `standHash()` ties the row library verdicts to the bytes of `control.lua`, `job.ts` and `report.ts`, so any edit there invalidates the recorded campaign. `cityBlock.lua` and `railTraffic.lua` have not been moved to the shared modules.

## Space Age book blocks in batches: `verify:blocks`

Proves every **distinct block** rather than every request: the same block appears in dozens of books, so it is measured once.

```bash
npm run verify:blocks -- collect                                  # books of all targets on six surfaces (0.1/s and 1/s), distinct blocks
npm run verify:blocks -- list                                     # how many there are and what each wave measures
FBS_GAME_SLOTS=8 npm run verify:blocks -- run --surfaces gleba --wave used --batch 90 --slots 1
npm run verify:blocks -- run --surfaces nauvis --ids cd070a1813a9 --again --stretch 9
npm run verify:blocks -- judge                                    # verdicts again from the files of games already played
npm run verify:blocks -- report                                   # failed blocks by number of targets, and how many books are proven
```

- **Distinct block** — surface and contents (entities, ports, recipes) without names, numbers or rates. A block's kind is surface, recipes and stamp.
- **Waves:** `used` (the most used block of each kind), `largest`, `smallest`, `rest`. Blocks over `--max-entities` (3000) are skipped, and their number is printed.
- **Batch:** each block on its own surface, inputs receive the planned rate, outputs are drained, raw materials are fresh. Blocks of similar duration run together.
- **Duration:** at least 30 min of game time, 60 on Gleba, more for slow recipes and loops (`ticksFor`).
- **Verdict** is taken over the second half of the run. `OK` — the plan within 2.5 % and counting error. `SHORT` — shortfall, `DEAD` — the block stopped, `RISING` — still growing, needs `--stretch`.
- **Cause of a failure:** `FBS_PROBE=1` writes the contents of every machine every 5 min of game time (`stock` in `blocks.json`).
- **What the stand does not prove:** connections between blocks, blocked outputs, stale raw materials on Gleba.

## City-block field, as on the website

```bash
npm run verify:city-block-field -- logistic-science-pack=1 --crossing overpass --dry   # the book only: size, trains, SHA-256
npm run verify:city-block-field -- logistic-science-pack=1 --size 100x100 --trace   # a short run with a log
FBS_GAME_SLOTS=6 npm run verify:city-block-field -- chemical-science-pack=1 --crossing overpass --warmup 120 --window 160
```

- `--crossing compact|overpass|overpass-wide|wide|wide-tight|boulevard|plaza` — the kind of roads and junctions (`overpass` and `overpass-wide` use the Space Age catalog on Nauvis and enable the `elevated-rails` mod in the game).
- `--shape dense|square|chunks` or `--size` — block shape or your own block size.
- `--finish lights|paved|avenue|industrial|solar|solar-paved` — decoration.

The verdict is the same as in the next section.

## City-block network where one stop feeds several consumers

```bash
npx vite-node tools/ingame-verify/src/multiConsumer.ts -- --dry            # books only: trains, size, layouts, SHA-256
FBS_GAME_SLOTS=6 npx vite-node tools/ingame-verify/src/multiConsumer.ts -- 4 --trace   # a short run with a train log
FBS_GAME_SLOTS=6 npx vite-node tools/ingame-verify/src/multiConsumer.ts -- 3 4 --slots 2   # full runs
FBS_GAME_SLOTS=6 npx vite-node tools/ingame-verify/src/multiConsumer.ts -- --plan plan.json --window 960   # a planner's book, 16 h
FBS_GAME_SLOTS=6 npx vite-node tools/ingame-verify/src/multiConsumer.ts -- chem9 --hold electronic-circuit:iron-plate   # full chests
npx vite-node tools/ingame-verify/src/multiConsumer.ts -- --judge tools/ingame-verify/.work/multi-consumer/4-full.json
```

- **Log** (`lua/cityBlockNetwork.lua`, `job.log`): every train state change, every stop with its cargo and the condition that ended it, every wait with its place, signal and the train ahead; once a minute, the chests and the output of each workshop.
- **Verdict** (`multiConsumerVerdict.ts`) is computed from JSON: sinks over whole trips, unloading over whole train sequences. The longest pause of a sink or a workshop must not exceed the planned interval between visits.
- **Plan from a file** (`--plan`): `modules`, `links` and `targets` from `planCityBlocks`. A target is counted per item: the sum of all sinks, and a by-product the player also ordered is judged by the share that goes to the target. The rest of a by-product is only removed.
- **Window.** A `--window` of eight hours or more also judges the second half separately: losses that start late are invisible in the average over the whole window. Input chests take hours to fill, so a book with surplus supply is only checked by a long run (16 h). When a run ends before the tour chests are full, the verdict says so in a note and names the hour at which they would have been.
- **Waiting for room.** A stop that opens only for a full load (`TrainFlow.waitsForRoom`) keeps its train where it was loaded. While the chests have no room for the load, this is not idle time: `noRoom` in the log is the last moment room was missing. While such a train stands at a workshop stop, trains heading to that workshop or trying to leave it do not count as stuck either (`behindRoom`). All other waits are judged as usual.
- **Seed.** What the book description asks to put into machines by hand (`Seed per …`) is placed once after building, and nothing else.
- **Who took the place.** When nobody was in the workshop at the start of a wait, the cause is whoever got the place during the first pass over the limit queues (5 s).
- **A consumer's share in a tour** is computed from what was delivered. When a stop's chests have no room for a load, the train carries the rest further; this is not a tour error, and a note says how many such visits there were. A train that left with cargo from chests that were not full is still an error, with a limit of 1 %.
- **The field stalled** (a train showed up nowhere for longer than `--boundary`, by default 10 min or two planned intervals between visits): instead of an error you get a snapshot of all trains and stops and the cycle of waiting.
- **Exit code:** 0 — all `PASS`, 2 — there is a `PASS_WAITS`, 1 — there is a `FAIL` or an error.

## What happens in the game

1. Node runs `EngineOrchestrator` with `VanillaSubsetCatalog` and takes from `ExportArtifact` the export string and `SpatialBlueprintIR.ports` of each blueprint.
2. The game starts in `--test-scenario` mode with the scenario `lua/control.lua` and a generated `job.lua`. For `gameVersion: 'vanilla-2.0'` only the `base` mod is enabled.
3. The scenario imports the string the way the game does: `import_stack` → `build_blueprint` → `revive` every ghost → apply `insert_plan` (modules). A book is imported whole, and each blueprint is built on its own lab-tile surface. For blueprints with `snap-to-grid` and `absolute-snapping`, the chunk generation bounds and the placement point are computed from `blueprint_snap_to_grid` and `blueprint_position_relative_to_grid`, so that no entity lands outside the prepared chunks.
4. Power comes from an `electric-energy-interface` with a pole wired to every electric network of the blueprint. An entity outside the blueprint's pole coverage stays unpowered and is reported as a build error.
   - **Mining blueprints** (`mining` in the scenario): the scenario first places the resource — ore under the whole mining area of every drill, an oil well under every pumpjack. Without a resource the game does not even place a drill ghost, so the stand finds the blueprint offset by a trial build. Deposits are refilled every second (the blueprint is calculated without depletion); drill productivity is set by `productivityBonus`.
   - **Power plants** (`power` in the scenario): before building, the stand places water three tiles deep and three wide behind each offshore pump (in the pump's direction, as in the golden `tests/fixtures/energy`; the offset comes from a trial build), and the `electric-energy-interface` becomes a load instead of a source: `power_usage` is exactly `plannedMW`, production is 0. Fuel inserters are powered by the plant itself, so the stand puts 5 units of fuel into each boiler once, as a player would by hand. The `electricity` target (`Ports = int.`, an internal target) is the energy the load received by the electric network statistics (`input_counts` on the stand's pole), in MW. For comparison the report prints the gross generator output (sum of `energy_generated_last_tick`) and warns if the load received more than the gross or less than 90 % of it. The load is wired to every network of the blueprint, so the stand would itself join a broken plant: more than one network is a build error.
   - **Robot factories** (`robots` in the scenario): Node takes the plan of `DagProductionSolver` with a catalog in which nothing makes the `rawItems`, and builds the blueprint with `buildRobotFactory`. The blueprint carries no robots, so the stand puts `robotCount` robots evenly into its roboports (`roboport_robot` inventory) and gives the force the robot research bonuses (`worker_robots_speed_modifier`, `worker_robots_storage_bonus`). The ports are the logistic chests on the edges themselves: the stand fills the passive providers on the west and empties the requesters on the east, without loaders. The report prints how many robots entered roboports and how many were idle at the boundaries of the measurement windows (0 is a warning: output is limited by the fleet, not by the machines). Roboports in several logistic networks are a build error.
5. Every item port gets a loader and a chest: at an input the chest is always full, at an output it is emptied. Once a second the script counts how many items left or arrived. A fluid port is served directly in the pipe segment: an input is topped up every tick, an output is drained above half of the segment.
6. For blueprints with labs (`lab`) the stand enables a 6-pack technology (`atomic-bomb`, 45 s), scales `force.laboratory_speed_modifier = energySec / 60 - 1` to the catalog's planned 60 s cycle (after `reset_technology_effects`, so that prerequisites add no extra bonuses) and resets `force.research_progress` when it reaches 0.5, keeping research continuous. For `rocket-silo`, `launch_rocket()` is called every tick while the status is `rocket_ready`, and parts produced are counted as `products_finished * rocket_parts_required + rocket_parts`. Internal final targets (`research`, `rocket-part`) are checked for shortfall like physical output ports (`Ports = int.`).
7. The factory warms up for at least `--warmup-ticks` (10 min of game time by default), then until all steadiness conditions hold between two adjacent ten-minute segments (but no longer than `--max-warmup-ticks`, by default 2 h of game time, 6 h for megabases):
   - the total flow of every resource at the ports and of every internal target (`research`, `rocket-part`) is non-zero and changes by no more than 1 % on outputs and targets and 5 % on inputs;
   - the stock of every fluid in pipes and tanks changes by less than 5 % of its own production per segment;
   - the mass balance at item ports (input + production against consumption + output by the game's statistics) differs by less than 5 % — this rejects a false steady state where input belts are saturated while the main bus is still filling.

   The measurement of `--measure-ticks` (10 min of game time by default) follows. If the warm-up limit runs out first, the report prints the reason (`unsettledReason`).

## Modes: real load and connected modules

A default run checks whether the blueprint **can** deliver the plan: raw materials are unlimited and the sinks take everything. The modes put it into factory conditions. All are off by default (the game's job is then byte-for-byte the same as without them) and they combine.

### `--supply planned` — supply exactly as planned

Each input port receives `ratePerSecond` and no more. Instead of a chest with a loader, the port is preceded by one tile of the fastest belt onto which the script places items: half of the plan on each lane, evenly over time. If the input is stalled the supply waits, but at most 5 s of the plan can be caught up (`PLANNED_BACKLOG_SECONDS`); the rest is lost. Fluid is topped up the same way: the plan per tick with the same backlog.

- **Proves:** the planned inputs really are enough for the planned outputs, and no branch relies on surplus raw materials.
- **Does not prove:** behaviour with one-sided or bursty supply. The lanes here are even; `--linked` shows how a flow from another module arrives.

### `--block-outputs <ticks>` — blocked outputs and recovery

After the first measurement all outputs stop accepting (chests closed, fluid and rockets not taken, research halted). After the given number of ticks the outputs reopen, the factory gets `--recover-ticks` (36 000 by default = 10 min of game time) to come back, and a second measurement follows — **it decides the verdict**. The output blocking table shows:

- `Before/s` — output of the first measurement, that is, the usual result of the stand;
- `Lowest after/s` — the worst measurement-long segment since reopening;
- `Returned after, s` — the time from which no segment was below the plan minus tolerance; `DID NOT RETURN` — even the last one is below.

The lines `less after blocking than before it` list recipes that run fewer cycles than before the block, with statuses and tiles of the slowest machines. When the plan is met this is usually not a defect: during the block the machine slots and belts filled up, and the second measurement is eating through that stock (the `Game stats/s` column is then lower than `Actual/s`). To measure without the stock, increase `--recover-ticks`.

The warning "output may oscillate" means that after reopening the output had already reached the plan and then fell below tolerance again. "Recovered" is only true within the observation: a beaconed factory at 2 PU/s showed OK after 10 and 30 min and `FAIL` after 60 min, because after a block it oscillates without damping. With this warning, repeat the run with a larger `--recover-ticks`, and make the control run without blocking using `--measure-ticks`.

### `--linked <N>`, `--linked book`, `--linked book-lanes` — connected modules

Several blueprints in one game with their ports joined; the sum over the free ports of the whole factory is judged. If the stock of some copies covers the sum while another makes less than its plan, the verdict still follows the sum, but the report names that copy.

- `--linked 3` — three copies of one blueprint on shared supply. Each input port of the module gets a group of belts with the combined plan of the copies, and an `M → N` balancer (`src/balancerDesigns.ts`) splits it between the copies; their outputs are merged the same way. Together with `--compose module` this is a replicated module.
- `--linked book` — the blocks of a modular book assembled into a factory: the ports of an item's producer are joined to the ports of its consumers (a straight belt, or a balancer for M → N). Ports of one item in one block share a belt if their plan fits on it. An item that the blocks deliver beyond their neighbours' needs (a final target also consumed by another block) gets a free output for the surplus.
- `--linked book-lanes` — the same, but with a lane balancer behind every producer port if one lane is not enough for at least one consumer belt.

The repository has balancer designs of its own up to `8 → 8` (`packages/data/src/balancers.ts`), none of them for lanes. To use another set, put it in the same format into `tools/ingame-verify/.work/balancers.json`; the folder is in `.gitignore`, and the file replaces the designs of the repository. If a combination is missing, the stand names it.

The belt between ports is replaced by the game's `linked-belt`: it carries both lanes as they are and passes back pressure. The vanilla one carries only 15 items/s, so this mode enables the stand's own mod `lua/link-mod` with a copy running at the speed of the fastest belt. The fluid ports of a group are levelled every tick to the same fill, like one pipe segment.

- **Proves:** the modules work together when the flow between them is split by real splitters, the lanes arrive as the producer laid them, and back pressure from one module reaches its neighbour.
- **Does not prove:** that such belts can be laid on the map, how much room they take or how long they take to fill (the connection length is zero). Pipe limits are not visible either: a long pipeline needs pumps in the game. Each raw material port of a book gets its own source.
- The repository has no balancers larger than 8 → 8; a scenario that needs a larger one reports `NOT RUN` with the reason.

### `perPort` — a verdict for every output port

The mode `VerifyModes.perPort` is available from code only (`verify:ingame` does not enable it, `rows:probe` does by default). The default verdict judges the sum of a resource, so a starved copy hides behind its neighbours. In this mode:

- the measurement starts only when every free output port has settled on its own (the same rule as for the sum);
- a run that reached the warm-up limit without settling, or used a fixed warm-up outside this mode, fails;
- a port fails if its shortfall over the measurement exceeds `max(2.5 % of the plan, one recipe batch)`. A batch is the number of items a machine outputs per cycle according to the catalog (`automation-science-pack` 1, `military-science-pack` 2, `production-science-pack` 3). The resource sum is still judged by the 2.5 % alone;
- a port whose batch exceeds 10 % of the plan over the measurement fails outright: the rule cannot see starvation there;
- the measurement lasts until the plan of the slowest output port reaches 1 800 units (no less than the requested length and no more than 7 200 s): 1 800 s at 1/s, 3 600 s at 0.5/s. The output of a steady port swings by a constant number of items — up to ±19 per window — so over 600 s a healthy copy at 0.5/s showed from −3.4 to +3.2 %;
- a blueprint with fluids (by recipe flows and ports) warms up for at least 3 600 s.

It does not combine with `--linked`: connected ports have no counters.

## Measurement for `PassingConsumerRule`

The `passing-consumer-<inserter>` scenarios reproduce the row "furnaces → consumer inserter → one more furnace onto the same lane" (see the `passingGears` example in `tests/invariants/validator-row-cases.test.ts`). One row is one blueprint of a book: the flow past the inserter is set by planned supply, the inserter's plan by the speed of the machine it feeds, and the amount taken is visible from the belt balance. The sweep covers the inserter's plan, its tier, the lane (near or far from the inserter), the kind of flow (`furnaces` — from furnace inserters, `belt` — uniform) and the ratio of flow to plan. A table is printed instead of ports; the verdict only says whether all rows were assembled.

## Reading the report

The verdict is taken on the sum of the ports of one resource and direction:

- **output below the plan by more than the tolerance** (`--tolerance`, 2.5 % by default) — `SHORTFALL`, the scenario fails;
- output above the plan is not an error: the machine count is rounded up, and the stand's sources and sinks are unlimited;
- a deviation of input consumption is a warning, not a failure;
- an imbalance between ports of one resource with a correct sum is a warning.

A scenario also fails if the game could not place an entity, left a module slot empty, found an unpowered entity, or an output port delivered a foreign resource.

Probabilistic outputs (`probability < 1` in the game prototype — notably `uranium-processing` with `0.7 %` U-235 and `99.3 %` U-238) have their own rule; for ordinary outputs (`probability = 1`) nothing changes. A probabilistic output is `OK` if all three hold:

1. the craft rate of the recipe's machines is not below the plan within the `2.5 %` tolerance;
2. the amount of the item delivered to the output port equals the amount the machines produced by the game's statistics, allowing for items still on belts (`±max(2, ports×2, ⌈rate×15 s⌉)`);
3. the output port of this resource holds no foreign item.

The expected count from the actual number of cycles and the productivity bonus, and the binomial deviation in $\sigma$, are printed for reference  and do not affect the verdict.

The `Game stats/s` column is the same flow by the game's built-in production statistics (produced minus consumed by machines). It does not depend on the stand's counters; a difference from the `Actual/s` column means buffers are still filling or the stand is counting the wrong thing.

For a failed blueprint (and always with `--verbose`) a machine table by recipe is printed: planned recipe cycles per second, the ceiling of the machines in the game at their actual speed, cycles done (without bonus productivity cycles) and statuses at the end. Below it are the least loaded machines of each recipe with their blueprint tiles. This shows which link of the chain is starved or blocked and where to look.

The section `The engine catalog differs from the game prototypes` compares craft time, ingredients, products and machine speed with `VanillaSubsetCatalog`. It helps tell a layout error from stale data.

The `calibration` scenario checks the stand itself: three straight belts must carry exactly 15, 30 and 45 items/s. If it fails, the other scenarios are not run.

## Probe: what happens inside

`--probe` writes `result-probe-<blueprint number>.json` next to `result.json`:

- `entities` — the state of every entity at the end of the measurement, in blueprint tiles: the contents of each belt lane (`lines`, line 1 is the left one in the direction of travel, 2 the right one), the status and held item of an inserter; for pumps (`type: "pump"`) the status, the instant flow over the last tick (`pumpedLastTick`) and the average flow per second (`pumpedPerSecond`), the fluid, fill and capacity of the pipe segment; for machines (`type: "machine"`) the recipe, status and cycles per second;
- `series` — one entry per window (30 s of game time) from the start of the run: accumulated cycles of each recipe, the stock of each fluid in pipes and the count of each item on belts.

This is enough to find where the flow stops: an empty lane behind a splitter, a machine with `full_output`, a buffer that is still filling, or a slow oscillation of the whole factory.

## Assumptions and limits

- **Game version.** Lua API names are checked against `doc-html/runtime-api.json` of Factorio 2.1.25. The fluid API in 2.0 is different (`LuaFluidBox`), so the scenario will not run on 2.0 without changes.
- **Research.** All recipes are unlocked. Inserter capacity bonuses are set by `--research`: the default `engine-model` repeats the engine catalog's assumption (an ordinary inserter takes 1 item, a bulk one 4), `max` corresponds to fully researched `inserter-capacity-bonus`.
- **By default a blueprint is checked in isolation.** Sources give any amount to every input port, sinks take everything. Planned supply, blocked outputs and neighbouring modules are enabled by the modes.
- **Ports on the perimeter.** The loader and chest occupy three tiles outward from a port, so the stand rejects a port inside the bounding box before launching the game.
- **Robot factories.** The stand measures them as a single blueprint without connections; `--supply planned` does not apply to chest ports, and `--block-outputs` is untested on them. Any other roboports of the same force on a surface would merge into the blueprint's network, so each blueprint stands on its own surface.
- **Turbo belts** exist only in Space Age: in the base game the fastest loader carries 45 items/s.
- **Slow failures.** A tank that fills over hours does not break flow steadiness. To catch a block caused by a full tank, increase `--warmup-ticks`.

## Adding a scenario

Add an entry to `src/scenarios.ts`: a `ProductionIntent` or a function returning a ready `ExportArtifact`. `default: true` includes the scenario in a run without `--scenario`. The `table` field turns the scenario into a measurement: each blueprint's table is printed instead of its ports.

If the Lua scenario needs a new job field, add it to `VerifyJob` in `src/job.ts`: `tests/invariants/ingame-verify.test.ts` checks that `control.lua` reads only fields it actually receives.
