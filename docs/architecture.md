# Architecture

Factorio Blueprint Studio is a compiler. A production goal goes in, a blueprint string comes out, and the stages between
them exchange only four immutable data structures. Everything runs in the browser.

- [The pipeline](#the-pipeline)
- [Packages](#packages)
- [Rules the engine keeps](#rules-the-engine-keeps)
- [Game data](#game-data)
- [Solvers](#solvers)
- [Blocks and stamps](#blocks-and-stamps)
- [One factory from many blocks](#one-factory-from-many-blocks)
- [Rows](#rows)
- [Validation](#validation)
- [Factory simulation](#factory-simulation)
- [Rust cores](#rust-cores)
- [Railway city blocks](#railway-city-blocks)
- [Malls](#malls)
- [Balancers](#balancers)
- [The site](#the-site)
- [The in-game test stand](#the-in-game-test-stand)
- [Offline tools](#offline-tools)

## The pipeline

```mermaid
flowchart LR
  I[ProductionIntent] --> S[IProductionSolver]
  S -->|ProductionGraphIR| G[ISegmentationPolicy]
  G -->|FactoryPlanIR| L[StampRegistry and composers]
  L -->|SpatialBlueprintIR| V[ValidationPipeline]
  V -->|valid layout| C[BlueprintCodec]
  C -->|ExportArtifact| W[Site]
```

| Data | Contents |
|---|---|
| `ProductionIntent` | What the player asked for: targets, rates, belts, machines, modules, limits |
| `ProductionGraphIR` | Recipes, machine counts and flows |
| `FactoryPlanIR` | The graph split into blocks with input and output ports |
| `SpatialBlueprintIR` | Entities on an integer tile grid, with wires, rails and physical ports |
| `ExportArtifact` | The blueprint or book as a string, with the trace of every stage |

`EngineOrchestrator` runs the pipeline and records it in `PipelineTrace`. Stages know each other only through the interfaces
in `packages/ir/src/ports.ts`, so a solver, a stamp or a validation rule can be added without touching the others.

## Packages

| Package | Purpose | May import |
|---|---|---|
| `packages/ir` | Types only: the data above, prototypes, ports, diagnostics | nothing |
| `packages/data` | Game data sets and the catalog over them, rotation of sizes and fluid ports | `ir` |
| `packages/engine` | Solvers, segmenters, stamps, composers, validators, codec | `ir` |
| `packages/renderer` | Canvas 2D drawing | `ir` |
| `packages/mapgen` | The game's map generator | nothing |
| `packages/solver-highs` | The HiGHS solver behind `IProductionSolver` | `ir`, `engine` |
| `apps/web` | React interface, web workers, wiring of the parts | all of the above |
| `packages/cli` | Command line and library for Node.js, one npm package | `ir`, `data`, `engine`, `solver-highs` |
| `crates/` | Rust versions of the slow searches and validators | no TypeScript package |
| `tools/` | Test stand, generators, measurements | anything; nothing imports `tools/` |

ESLint (`no-restricted-imports`) and TypeScript project references enforce the table. The engine imports no React, DOM or
Node module, because it runs in the browser, in workers and in Node.

## Rules the engine keeps

1. **Integer tiles.** Layout code works with the top-left tile `(tx, ty)`. Only `BlueprintCodec` converts to the centres the
   game uses: `x = tx + width / 2`, `y = ty + height / 2`.
2. **Sizes depend on rotation.** Occupied tiles and fluid ports come from the prototype helpers with the direction, never
   from numbers in a stamp.
3. **Determinism.** No clock and no randomness: one request on one engine version gives the same bytes. Where a search is
   limited, the limit counts steps, not seconds. Seeds and time limits come from the application.
4. **No game numbers in logic.** Speeds, crafting times and sizes come from `IGameDataCatalog`.
5. **Power poles belong to the stamp.** They are part of the repeating pattern, not scattered over a finished layout.
6. **Names are for the player, and come last.** Blueprints inside the engine have labels that libraries, reports and the in-game stand
   know them by. `namedArtifact` puts the names and the "Bring" and "Get" lines into the finished strings of a belt factory, so they cannot
   change a building; `engineString` gives the string with the engine's label back. Other kinds name their blueprint where
   they build it. Both take their words from `naming/playerNames.ts`: plain English made of IDs, without texts of the site.
7. **The format comes from the game.** `tests/fixtures/` holds strings exported from the game; the codec is checked against
   them and never written from memory.

## Game data

`factorio --dump-data` writes the prototypes of the installed game. `tools/catalog-gen` keeps the facts the engine needs and
writes `packages/data/src/generated/`. `CatalogProfile` adds decisions that are not in the game: the role of a machine in a
layout, recipes that are off by default, inserter throughput. `DatasetCatalog` puts both behind `IGameDataCatalog`.

Machines are chosen by what they can do: every machine whose crafting categories match the recipe is a candidate, and the
player's preference decides. On *Space Age* surfaces the catalog also applies surface conditions, freezing and spoilage.

## Solvers

- **`LinearProductionSolver`** balances all flows with a linear program: first the least raw material, then the least work.
  Oil, by-products and catalyst loops need no special case. A plan in which the refinery would be stopped by its own
  by-product is replaced (`solvers/steadyPlan.ts`).
- **`HighsProductionSolver`** uses the same model with [HiGHS](https://highs.dev) compiled to WebAssembly and can choose
  recipes, modules and beacons together with the plan. *Space Age* requests use it.
- **Solids that come with a fluid.** A recipe stops when one of its products is full. Where the factory uses such a solid and also
  needs the fluid (stone and molten iron on Vulcanus), the plan makes 2 % more of the solid than the consumers take and gives
  every maker that the product cannot do without its own way out (`solvers/coproductOutlet.ts`, used by both solvers). The composers keep
  an outlet on each belt of such a maker. The player gets a warning to keep it clear, and one for each surplus that uses the fluid
  up: when that backs up, the solid runs short.
- An item in `options.suppliedItems` is treated as raw material: the player brings it.

A request too large for one factory becomes a book of identical ones (`splitFactories`).

## Blocks and stamps

`LayoutAwareSegmenter` splits the graph into blocks and joins a producer with its consumer where direct insertion saves
space. `StampRegistry` holds the block templates, called stamps. Each stamp says with `score()` whether it fits a block; all
that fit are built and checked, and the optimisation profile (`compact`, `cheap` or `ups`) picks one of the valid results.

Some stamps read a library of machine cells found offline (`stamps/cells`). The search never runs while the player waits.

## One factory from many blocks

`layoutMode` decides what happens to the blocks:

- **`modular`**: a blueprint book, one page per workshop.
- **`main-bus`**: `MainBusComposer` puts the blocks beside a shared bus.
- **`compact-factory`**: one dense rectangle. `CompactFactoryComposer` climbs a ladder until a step succeeds: all blocks at
  once, blocks grouped into workshops, copies of a smaller factory, a main bus.

The compact composer places blocks by the length of the belts between them and routes with A* over the tile grid, with
bundling, tunnels, and tearing up nets that stand in the way. Fluids of one name share a pipe tree. The step budget is fixed,
so a hard request ends with a clear refusal instead of a frozen page.

## Rows

Most hand-made factories are rows of machines with belts between them. `packages/engine/src/rows` builds factories this way:
workshops are stacks of rows, and the belts between two rows are a small routing problem that is solved exactly. The best
workshops were searched offline (`tools/row-composer`) and are stored in `rows/library`; a request is put together from them,
or answered by an exact entry.

Rows are an `ILayoutStrategy`: a layout that fails validation is dropped, and the ordinary composer answers. The library
records which layouts were measured in the game, for which rates, and their SHA-256.

## Validation

`ValidationPipeline` checks every candidate. The rules, one class each in `packages/engine/src/validators`:

- overlaps, power coverage, wires, belt and pipe connections;
- inserter throughput and the load of each belt lane, through splitters, side loading and tunnels (`LaneFlowValidationRule`);
- the steady state of the whole factory: does every output reach its plan when machines compete for belts and fluids
  (`SteadyStateOverdrawRule`);
- a way out for a solid that is made together with a needed fluid (`CoproductOutletRule`);
- the time to fill the belts (`WarmupTimeRule`), spoilage, heating, railway signals.

The validator is a model written by the authors of the generator, so it can be wrong in the same way. The
[test stand](#the-in-game-test-stand) is the judge.

## Factory simulation

`packages/engine/src/simulation` lives through a factory item by item instead of solving for its flows. The rules of
`ValidationPipeline` stay as they are; nobody calls the simulation during generation, and it raises no errors on the site:
the player starts it as the "Test run".
The freshness check of Gleba factories (`freshnessIssues`) reads the same core.

```ts
const report = simulateFactory(blueprint, catalog, { supply: 'planned', maxSeconds: 4 * 3_600, maxEvents: 50_000_000, onSegment });
```

| In the report | Contents |
|---|---|
| `outputs` | Each product: planned and simulated rate, and the rate of every minute from the start. Labs and silos count what they make. `surplus` marks a by-product to take away: it is never called short |
| `ports` | Flow of each item port by lane |
| `machines` | Share of time at work, and what the machine waits for the rest: an item, `fuel`, `output` (its product has no way out), `circuit` |
| `belts` | Average flow of each belt tile by lane |
| `shortfall` | Present when a product is more than 2.5 % short: the chain from it to the first machine that starves, and the kind of cause: `supply`, `transport`, `capacity`, `circuit`, `loop` |
| `measuredSeconds` | What the rates are averages of: ten minutes, and up to an hour when a product looks short, because many factories work in waves |
| `settled`, `complete` | `settled: false`: still filling or working in waves. `complete: false`: the event limit cut the run short. Neither is a verdict |

- `supply: 'planned'` gives every input its planned rate, `'unlimited'` full belts. A factory can hold its plan with the second
  and not with the first.
- A pasted blueprint has no ports and no plan: `pastedFactory(source, layout, reading, catalog)` works them out from `readBase`, and the
  report then compares a product with its machines at full speed, less what other machines of the blueprint take. Pass its `ports`
  in the options. A fluid counts as a product when no recipe of the blueprint takes it.
- The function runs to the end in one call. In the browser call it in a worker and end the worker to cancel. A core does about
  2–4 million events per second: 750 entities settle in 1–2 s, 6,000 entities in about 20 s, and two hours of a factory of 16,000
  entities take half a minute. `maxEvents` is the deterministic limit; do not use the clock.

**How it works.** An event wheel in whole ticks. A lane is a queue in which an item never comes closer than a quarter of a tile to
the one ahead, so its place follows from the time it came in. Arms and side belts squeeze items into gaps, splitters alternate
per lane or follow their priorities, hands fill over a belt, machines stock ingredients for the crafts of one arm turn, pipes
are bodies of fluid with a level that circuit conditions read. Numbers come from the catalog; the sources of the rest are
named in the code.

**How far to trust it.** One rule was chosen by records (see below), nothing else was fitted to them.
`npm run simulate:calibrate -- --large` prints simulated against measured for every blueprint with a stand record:

| Blueprint | In the game | Simulated |
|---|---:|---:|
| Red `cargo-wagon` 0.6/s, 39×60 | 81.7 % | 81.0 % |
| Red `cargo-wagon` 0.6/s, 55×62 | 101.7 % | 101.9 % |
| Red `car` 1/s, 81×67 | 89.7 % | 88.7 % |
| Red `car` 1/s, 84×66 | 102.2 % | 100.0 % |
| Yellow `fluid-wagon` 1/s, planned input | 86.6 %, in waves | 83.6 %, in waves |
| Yellow `locomotive` 1/s, planned input | 96.8 % | 96.7 % |
| Red `efficiency-module-3` 1/s, planned input | 96.2 % | 96.1 %, in waves, after four hours |
| Yellow `research` 1/s, planned input | 74.5 % | 75.0 %, after four hours |
| Yellow `research` 1/s, full belts | full rate | 100.0 % |
| 30 `plastic-bar`/s with fast arms, with bulk arms | 28.0/s, 29.3/s | 28.0/s, 29.3/s |
| 118 factories of the row library | all pass | all pass; mean difference 0.5 points, 116 within 5 |

- On these cases the error is **at most 3.5 points where a factory falls short of its plan**. Do not show a difference below 5 points as a
  fact. The two largest misses, 9 and 10 points, are above the plan. In one, an arm at the end of a belt moves 1.12 plates/s in the game
  and 1.23 here; the other makes more than its plan in waves.
- The large requests were generated again with today's engine. Nobody recorded whether the measured blueprints were the same bytes.
- One rule was chosen by these records and not by a source: which lane of a side belt wins when both press onto one lane. The red
  `car` and the yellow `fluid-wagon` depend on it.
- Even more than 5 points can be wrong: the dense red `utility-science-pack` 1/s gives 100.5 % on the stand and 109.7 % here.
- Not calibrated: loops of spoilable items on Gleba, where a small error decides whether a loop dies. Use `freshnessIssues` there.
- A Kovarex loop first fills its own stock: 0.1 `uranium-235`/s gives almost nothing for three hours and then its full rate, and the
  run does not settle before. No such loop was compared with the game.
- Not modelled: power, robots, trains, drills, recyclers (a factory on scrap stands still here), heat, pipe throughput, circuits other than belt limiters and conditions on a fluid level.

It is a model by the authors of the generator, like the validator. The stand stays the judge.

**On the site** (`apps/web/src/testRun`) a run starts only by a button, in a Worker of its own, and stopping it ends the Worker. A result
belongs to the blueprint object it was made from, so a new generation, another workshop or an upgrade drops it.

- `summary.ts` turns the report into what the page says. Within 5 points a product counts as on plan and nothing is called short, although the engine
  already traces a shortfall at 2.5 %.
- The longest run is six hours of game time, and `maxEventsFor` limits the events by the number of entities: 120 to 300 million.
  Measured on one core, at the planned rate: 49 entities 0.2 s; 2,020 entities 36 s, because they work in waves for all six hours;
  12,500 entities 54 s; 15,700 entities 127 s in Node and 84 s in Chromium; 21,500 entities 168 s and 139 s. The heap grew by 0.7 GB at most, and the tab
  with its Workers took up to 1.2 GB, the generation included. Nobody has measured it on a phone. Above
  25,000 entities there is no button.
- A generated factory starts with inputs at the planned rate. A pasted blueprint gets full belts, unless the player
  named rates; an upgraded one gets what its inputs could bring before, as in the calculation of the upgrade.
- There is no button where a recipe has an item that spoils or a machine is a recycler. Other kinds of factories have no tab: run on their default requests, a mall
  gives no product at a port, and mining, power, robots, city blocks and ships have nothing that moves in the model.

The steady-state model (`strainsLanes`) agrees with the game on the red wagon, the red cars and the yellow `locomotive`. It reports
nothing for the yellow `fluid-wagon` and `research` with planned input, which fall short in the simulation and in the game.

## Rust cores

The slowest parts exist twice: in TypeScript, which is the reference and the fallback, and in Rust.

| Crate | Contents | Used by the site |
|---|---|---|
| `crates/kernel` | Route search of the compact composer | yes |
| `crates/validators` | Lane flow, steady state, belts, throughput, warm-up | yes |
| `crates/rows` | Channels between rows, search of row workshops | yes |
| `crates/railway` | Train deadlocks, traffic flow, signal selection | no, offline tools only |

Data crosses the border as flat integer arrays. Recorded cases (`tools/*-parity`) prove that both versions give the same
answer, and the bytes of a blueprint do not depend on which one ran. If a core does not load or crashes, the site repeats the
request in TypeScript.

## Railway city blocks

`packages/engine/src/railway` works from the targets alone. It divides production into workshops, sizes stations and trains,
places the blocks by annealing with a fixed seed, and lowers the rate until the field can be built, so the player sees only a
rate that was built.

- `crossingKinds.ts` is the single list of junction kinds, `blockSizes.ts` the list of block sizes.
- `buildRailBlocks` splits track into signal blocks as the game does; the overlap tables were measured in the game.
- `networkDeadlock.ts` proves that no group of trains can block itself.

Malls, mining, power plants, robot factories and space ships have their own folders: `mall`, `mining`, `power`, `robots`,
`ships`.

## Malls

`packages/engine/src/mall` keeps a list of items in stock instead of reaching a rate. Two builders share the recipes of `mallPlan.ts`:
`buildMall` for belts and `buildRobotMall` for robots.

- `mallPlan.ts` refuses, item by item, what one machine cannot make, and picks the four materials that serve the most items for
  each trunk (two belts, one material on each lane). One fluid, or one fifth material, comes along the backs of the upper machines.
- All trunks hang on one bus (`mallBus.ts`): a belt for every material, with a splitter at every trunk. So the player brings each
  material once. Where a tap runs east, the belts in its way are underground. The rows of the taps are fixed so that yellow
  undergrounds always reach; a test routes 2000 sets of taps.
- `mallMakers.ts` adds machines for the materials the mall makes for itself. They stand above the trunks that need them, and every
  product has a belt of its own on the bus. Their number follows from the arms, the lane and the time the chests need anyway.
- A part that is another building comes from the machine next door, by an arm between the two machines. It never comes out of a
  chest: a follower would empty the chest the player needs, and a chest in between would hold at least one more stack. A
  machine has two neighbours, so a part with more followers gets a second maker without a chest.
- `mallFill.ts` calculates how long empty chests take to fill, for the whole mall at once: splitters share a belt evenly, and what
  the mall makes waits on its belt. The game decides which arm takes first from a machine, so the model tries every order and
  keeps the worst.
- `MallRule` reads the finished blueprint and follows every lane, arm, pipe and chest: one material on a lane, one arm for an
  ingredient, every made material taken by a machine, one item and a limit in a chest, and no arm that takes from a chest.
- `robotMall.ts` gives every item a machine, a requester and a chest with a limit, in rows. The stock lies in passive providers, where
  robots may take parts for other items, or in buffer chests, which they leave alone; parts then get machines of their own.
  `RobotMallRule` checks requests, chests, pipes and the reach of the roboports. `robotTransport.ts` follows every delivery: what the
  chargers of the roboports give is usually the limit, so it sets their number and the filling time.

## Balancers

Belt balancers are data, not code: `packages/data/src/generated/balancerDesigns.json`, found offline by `tools/foundry` and read
through `packages/data/src/balancers.ts`. `balancerLayout` puts a design on belts of any colour; the site only looks one up.

- Every design says what it promises: full throughput for every set of belts or only part of it, the worst case as a number, and
  whether its inputs are emptied evenly. It also says how it was found: model, solver, status and how far the area proof goes.
- `tests/invariants/balancer-proofs.test.ts` proves each promise over all sets of full inputs and open outputs. Its belt model
  (`tests/support/balancerModel.ts`) reads only the tiles and shares no code with the search or the engine. Flow there is a
  fraction; a second model of single items checks the equal shares only.
- Nothing is side-loaded, so the two lanes of a belt never meet and the proof for a belt holds for each lane. The underground
  belts are short enough for yellow belts, and no other end stands between two that belong together.
- On the stand all of them keep their promises, the hardest sets of belts included: [results](in-game-results.md#balancers).

## The site

- **Workers.** Generation, improvement, analysis and the map each run in web workers. The page only draws.
- **First blueprint, then a better one.** The first result comes in seconds. On request, up to four workers try other
  layouts for up to two minutes; each must pass the full validation. An improved result depends on time, so it is stored in the
  browser (IndexedDB) and opened by its ID; it cannot be recomputed from the request.
- **Links.** `#f=` holds the whole request and works everywhere. `?r=` points to a stored result and works only in the browser
  that made it.
- **Kinds.** Belt factories, malls, balancers, mining, power, city blocks, robots and ships are modules in `apps/web/src/kinds`
  with one contract: a form, a generator and texts. A shared link starts its work by itself, so a kind must end for everything that
  its form and `decode` let through: it builds, or refuses before the work with the nearest size that builds. Limits count what the
  work grows with (machines, buildings), never the clock: `mostRobotMachines`, `mostSolarBuildings`, `miningLimits`.
- **Drawing.** `Canvas2DRenderer` handles camera, order and caching; an `EntitySkin` draws the entities. The site ships its own
  sprites. A player who owns the game can load the original ones from their folder; they never leave the browser.
- **Map.** `packages/mapgen` computes the terrain of a seed. `packages/engine/src/siteMap` reads a pasted base, even with
  unknown entities, finds its place, and works out what it makes, uses and lacks.
- **Pumpjacks on real wells.** The map generator replays which wells the game places in a field. `buildWellField` gets them with
  the ground around them (`WellGround`), leads pipes and poles round water, cliffs and buildings, and names each well it leaves
  out with the reason: of two wells too close together the richer one gets the drill. `origin` puts the block on its tiles. The
  wells are only as exact as the generator: see `chunkResources` in `packages/mapgen/src/surface.ts`.
- **Cliffs.** `cliff` of a sample is the line that the map draws. Where a building does not fit is `cliffFoot`, from the turned boxes of
  the cliffs in the game data: the two differ in a quarter of the tiles, and only the second agrees with the game.
- **Drills on real ore.** `buildPatchField` lays the lines of `buildMiningField` over one patch (`PatchGround`) in every offset
  and all four turns. A drill stays if it reaches at least half as many ore tiles as the best place on the patch, no other ore
  that it would dig as well, and has a free way for its belt. Of the positions that reach nearly all the ore that any of them
  does, the one with the most output per drill wins, then fewer belts, then fewer drills. Its belts always run south in the
  blueprint; `turns` and `origin` put it on the map. `PatchGroundRule` checks the finished blueprint against the same ground.
- **Analysis.** `analyseBlueprint` in the same folder runs that reader on one blueprint without a map. It guesses what unclear
  inputs carry, groups the machines, looks for the bottleneck and lists what the flow model does not see. `readBase` is the only
  source of rates there, so a more exact one can take its place by filling a `BaseReading`.
- **Upgrade in place.** `packages/engine/src/upgrade` changes names of entities and nothing else. The ladder is
  `next_upgrade` of the game data (`upgradeLadder` of `packages/data`, a parameter of the engine, because the catalog
  interface does not have it). `upgradeChecks.ts` refuses a replacement that would break the blueprint; underground belts are
  compared all together, since a longer reach or a common tier can join other ends. `upgradeBlueprint` reads the rates again
  with the inputs fixed as they were. A search raises the machines, arms or belts that limit the product, step by step, and
  then takes back every step that gave nothing. It counts calculations, not seconds, so it always gives the same answer.
  `renameSiteEntities` writes the names into the JSON of the pasted string, so the rest of a book and every unknown field
  stay.

## The in-game test stand

`npm run verify:ingame` imports a generated string into a real headless Factorio, builds it, feeds the inputs, waits until
the flows settle and compares every output with the plan. The usual tolerance is 2.5 %. It uses its own data folder and does
not touch the player's saves or mods. The free headless server is enough for it (`npm run verify:get-server`, Linux). It takes too long
for CI; the workflow `ingame.yml` runs a part of it once a week.
[Results](in-game-results.md) · [how to use it](../tools/ingame-verify/README.md)

## Offline tools

[`tools/README.md`](../tools/README.md) lists them all. `tools/simulate` runs a request or a blueprint string through the
[factory simulation](#factory-simulation) without Factorio. `tools/foundry` (Python, OR-Tools CP-SAT) and `tools/cell-synth`
search for machine cells, the foundry also for belt balancers, `tools/row-composer` for row workshops, `tools/rail-junctions`
for junctions. Each writes plain data into the packages; none is part of the site.
