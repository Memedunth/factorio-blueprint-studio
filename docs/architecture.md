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
6. **The format comes from the game.** `tests/fixtures/` holds strings exported from the game; the codec is checked against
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
- the time to fill the belts (`WarmupTimeRule`), spoilage, heating, railway signals.

The validator is a model written by the authors of the generator, so it can be wrong in the same way. The
[test stand](#the-in-game-test-stand) is the judge.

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

`packages/engine/src/mall` keeps a list of buildings in stock instead of reaching a rate.

- `mallPlan.ts` refuses, item by item, what one machine cannot make from solid materials, and picks the four materials that
  serve the most items for each trunk (two belts, one material on each lane).
- A part that is another building comes from the machine next door, by an arm between the two machines. It never comes out of a
  chest: a follower would empty the chest the player needs, and a chest in between would hold at least one more stack. A
  machine has two neighbours, so a part with more followers gets a second maker without a chest.
- `mallFill.ts` calculates how long empty chests take to fill at the latest. The game decides which arm takes first from a
  machine, so the model tries every order and keeps the worst.
- `MallRule` reads the finished blueprint and follows every lane, arm and chest: one material on a lane, one arm for an
  ingredient, one item and a limit in a chest, and no arm that takes from a chest.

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

## The site

- **Workers.** Generation, improvement, analysis and the map each run in web workers. The page only draws.
- **First blueprint, then a better one.** The first result comes in seconds. On request, up to four workers try other
  layouts for up to two minutes; each must pass the full validation. An improved result depends on time, so it is stored in the
  browser (IndexedDB) and opened by its ID; it cannot be recomputed from the request.
- **Links.** `#f=` holds the whole request and works everywhere. `?r=` points to a stored result and works only in the browser
  that made it.
- **Kinds.** Belt factories, malls, balancers, mining, power, city blocks, robots and ships are modules in `apps/web/src/kinds`
  with one contract: a form, a generator and texts.
- **Drawing.** `Canvas2DRenderer` handles camera, order and caching; an `EntitySkin` draws the entities. The site ships its own
  sprites. A player who owns the game can load the original ones from their folder; they never leave the browser.
- **Map.** `packages/mapgen` computes the terrain of a seed. `packages/engine/src/siteMap` reads a pasted base, even with
  unknown entities, finds its place, and works out what it makes, uses and lacks.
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
not touch the player's saves or mods. It needs an installed game, so it is not part of CI.
[Results](in-game-results.md) · [how to use it](../tools/ingame-verify/README.md)

## Offline tools

[`tools/README.md`](../tools/README.md) lists them all. `tools/foundry` (Python, OR-Tools CP-SAT) and `tools/cell-synth` search
for machine cells, the foundry also for belt balancers, `tools/row-composer` for row workshops, `tools/rail-junctions` for
junctions. Each writes plain data into the packages; none is part of the site.
