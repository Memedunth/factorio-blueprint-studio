# Engine quality scoreboard (`tools/engine-bench`)

One command shows how far the engine's blueprints are from ideal and where area and time go. The tool only measures: it
does not change the engine and is not part of `npm test` (only its pure parts are tested, in
`tests/invariants/engine-bench.test.ts`).

```powershell
npm run bench:engine
```

| Flag | What it does |
|---|---|
| `--scenario <id>` | only the selected scenarios (repeatable), without the catalog sweep |
| `--list` | list the scenarios and the matching in-game test stand scenarios |
| `--compare` | "before -> after" against the committed `baseline.json`, plus trade-offs listed separately |
| `--runs <n>` | median of n measurements after warm-up for each scenario (1 by default) |
| `--route-kernel` | use the WASM search for the compact composer, after `npm run kernel:wasm` |
| `--validator-kernel` | run the lane, steady-state, belt routing, warm-up and throughput rules in WASM, after `npm run validators:wasm`; can be combined with `--route-kernel` |
| `--map` | PNG maps of the blueprints in `.work/maps/<id>.png` |
| `--no-sweep`, `--sweep-only` | without the catalog sweep, or only the sweep |
| `--sweep-full` | add 10/s to the sweep |
| `--update-baseline` | rewrite `BASELINE.md` and `baseline.json` (full run only) |
| `--compose <option>` | compact composer option, repeatable; see below. Not allowed together with `--update-baseline` for trial options |
| `--breakdown` | area breakdown of the single factory: stamps, entities between blocks, empty tiles by cause (inside stamps, excess channels and margins, channels and margins within routes, packing holes) |
| `--audit` | audit stamps in the books of the selected scenarios (ports above ⌈flow / belt⌉, sides that obstruct joining) and "port -> port" pairs in factories; writes `.work/audit.md` |

`--compose` values. `channels` and `packing` are on by default, `off` disables both (for comparison); the others are
experimental and off by default:

- `channels`: width of channels and margins taken from the routes of the first pass (flat factory and the top level of
  workshops);
- `channels-workshops`: the same, also inside workshops;
- `channels-widen`: `channels`, and if the narrowed plan cannot be routed, only the channels and margins near the failure
  are widened and the factory is routed again (up to 4 times, with its own node budget);
- `packing`: placement search: better layouts by order and rotation as extra candidates on the flat factory and the top
  level of workshops;
- `no-replication`: skip the replication step, so a factory that does not assemble from workshops goes straight to the
  main bus.

The report of the last run is in `.work/report.md` and `.work/report.json` (the directory is in `.gitignore`).
Dependencies are only `packages/ir`, `packages/data` and `packages/engine`; the catalog is `VanillaCatalog`, as in the
tests.

**Exit code:** `0` means the mandatory conditions hold; `1` means a built scenario has a validation error, a repeated run
produced a different string, or the area lower bound exceeds the area; `2` is a launch error. A scenario that throws an
exception does not stop the run or change the exit code: it becomes an exception row in the table and in
`baseline.json`.

## Scenarios

There are 41 reference requests in `src/scenarios.ts`, each with an `id`:

- 15 scenarios of the byte-for-byte lock `tests/invariants/blueprint-bytes.test.ts` (with all beacon densities);
- budgets of the main bus (`main-bus-clustering`, `main-bus-compaction`) and of the single factory (`compact-factory`);
- book budgets from `tests/benchmarks/blueprint-quality.test.ts`;
- six science packs one at a time at 1/s in `compact-factory` (red with beacons);
- `research` 1/s on the main bus (yellow without modules, red with beacons), `research` 5/s blue with beacons on the
  bus, `research` 1000/60 /s blue as a book, 2 `processing-unit`/s red on the bus;
- five large factories in `compact-factory`: `research` 1/s red and yellow, 10 `processing-unit`/s red, `research` 5/s
  blue, 60 SPM + labs + 0.1 `rocket-part`/s red.

The requests repeat the tests byte for byte. `ingameId` points to the `npm run verify:ingame` scenario with the same
request; a test checks the match. The scoreboard does not start the test stand and reports it as not run.

## Metrics

All metrics are pure functions in `src/metrics.ts` and `packages/engine/src/areaFloor.ts` (the lower bound) over
`ExportArtifact`, `PipelineTrace.plan` and the catalog.

**Mandatory conditions:** 0 validation errors of level `error`; a repeated run gives the same `blueprintString`; the
lower bound is not larger than the area; the test stand verdict (id of the `verify:ingame` scenario).

**Main** (normalised by the sum of the targets' `ratePerSecond`): tiles per 1 item/s, entities per 1 item/s, generation
time. The first run warms up the engine, and the bytes of every measured blueprint are compared with it. Time depends on
the machine; `--compare` treats a time change of less than 10% or 250 ms as noise.

**Diagnostic:**

- book area: the sum of `width × height` of the blocks of the same request without `layoutMode`;
- composition multiplier: the area of the single factory divided by the book area;
- share of empty tiles: `1 − occupied / area`, with occupied tiles from `getEntityFootprint`, which accounts for `dir`;
- area shares by kind: machines, beacons, inserters, belts (with underground belts and splitters), pipes (with pumps and
  tanks), power poles;
- share of entities between blocks: `id` outside the `[firstEntityId, firstEntityId + entityCount)` ranges of the blocks
  in `CompactBlueprint.composition.blocks`;
- belt entities per machine, physical ports per book block;
- underground belt pairs between blocks (entrances are counted) and turns per 100 belt tiles. A turn follows the game
  rule: a belt is fed by exactly one side belt (belt, underground belt exit or splitter) and nothing from behind.

**Regularity** (`regularityMetrics`, a layout regularity section in `.work/report.md` and `BASELINE.md`). Measurement
only: does the factory look like one built by a person. It is not part of the search objective. Machines are entities of
the machine kind (`tileKind`, category from the catalog); their size comes from `getEntityFootprint` with `dir`. The
numbers do not depend on translation, 90 degree rotation or mirroring; for a book the counters are summed over blocks.
Checked by `tests/invariants/engine-bench.test.ts` on a row, two shifted rows, pairs around a beacon, a chaotic placement
and their rotations.

- **Share of machines in repeating rows.** A row axis is a shared line of centres of machines of the same size,
  horizontal or vertical. Machines on it are ordered and the sequence of steps between neighbouring centres is taken. A
  series is 2k neighbouring steps (2k + 1 machines) where every step equals the step k positions later, k = 1 or 2: a
  module of k machines repeats at least twice. A machine counts if it belongs to at least one series. Size is used rather
  than prototype: a person sees a row with an electric furnace among assemblers of the same size as one row. Example: 3×3
  assemblers with a beacon between pairs (`AAA BBB AAA AAA BBB AAA AAA`) have steps 6, 3, 6, 3, so this is a series with
  k = 2 and all 5 machines are in a row. Without the fifth machine (steps 6, 3, 6) the pair did not repeat completely and
  there are no three equal steps, so the result is 0 of 4.
- **Axes per machine.** The smallest number of axes (horizontal and vertical centre lines) that hold the centres of all
  machines, divided by the number of machines. It is the minimum vertex cover of the bipartite graph "centre rows -
  centre columns" with machines as edges; by König's theorem it equals the maximum matching. Lower is more even. Example:
  two rows of three assemblers, the second shifted by 2 tiles, give 6 different centre columns but 2 axes: 2/6 = 0.33.
  Four machines with no shared rows or columns give 4/4 = 1.
- **Turns per 100 belt tiles** is the same `turnsPer100BeltTiles` as in the diagnostics (`countBeltTurns`). Example: a
  staircase `>>>>v`, then three more `v`, then `<`, `v`, `>>` has 5 turns on 13 belt tiles.
- **Share of straight belts.** A segment is the longest chain of surface belts of one direction, each one tile ahead of
  the previous one. A turning belt starts a new segment; an underground belt or splitter breaks it. Tiles in segments of 4
  or more (`STRAIGHT_MIN_TILES`, longer than the side of a 3×3 machine) count as straight, as a share of all surface belt
  tiles. Example: the same staircase has segments 1, 4, 4, 1, 1, 2, so 8 of 13 are straight (62%); a straight belt along
  a row is 100%.

**Time by stage.** `EngineOrchestrator` takes a clock `now?: () => number` from the caller and fills
`PipelineTrace.timingsMs`: `solve` (solver), `segment` (segmentation), `stamps` (choosing and building stamps, including
those called by the segmenter and the beacon density choice), `compose` (composer), `validation`, `codec`, `quality`,
`other` and `total`. Each stage has its own time: a nested stage is subtracted from the caller, so the stages of one run
add up to `total`. Medians of stages over `--runs` may add up differently. Without a clock the engine creates no wrappers
and `timingsMs` stays empty; `Date.now()` and `performance` do not appear in `packages/engine`.

To measure a kernel, run the scoreboard twice with the same `--scenario` and `--runs 5`, with `--route-kernel` (or
`--validator-kernel`) in one of them. `.work/report.json` contains the SHA-256 of the blueprint string, the area and
`composeRunsMs` for every run. The cold load and compile time of WASM in Node is recorded in `routeKernelLoadMs` and
`validatorKernelLoadMs`, separately from engine stages.

## Area lower bound

`floorTiles` (`packages/engine/src/areaFloor.ts`; the "Quality" card on the site shows the same bound) is computed only
from the plan (`FactoryPlanIR`: `machineId`, `ceilMachineCount`, `beaconCount` of the nodes), without a layout. It is
the total area of the entities without which the plan cannot work:

```text
floorTiles = Σ ceilMachineCount × machine area
           + ⌈Σ ceilMachineCount × beaconCount / M⌉ × beacon area
           + ⌈T / 2⌉ × 1
```

1. **Machines.** A blueprint places at least `ceilMachineCount` machines of every node, and machines do not overlap.
2. **Beacons.** Every machine of a node must be in range of `beaconCount` different beacons: that is
   `I = Σ machines × beaconCount` "links". One beacon links at most `M` machines, so there are at least `⌈I / M⌉`
   beacons. `M` is the largest number of `w × h` machines that can intersect the beacon's effect area
   (`beacon width + 2 × supplyRadius`) at the same time without overlapping the beacon or each other. It is found by
   exhaustive enumeration of placements in raster order with the bound "placed + ⌊free cells in the rows below / machine
   area⌋" (`maxMachinesPerBeacon`). For the vanilla beacon (3×3, radius 3) `M = 12` for 3×3 machines, `8` for 5×5 and
   `4` for 9×9. If the plan has machines of several sizes, the largest `M` among them is used. Only sizes of machines
   that have beacons in the plan are considered: a beacon over a machine without beacons in the plan adds no required
   coverage, so it does not affect the bound.

   The enumeration is limited by a deterministic node counter (`PACKING_NODE_LIMIT`, 400 million; 3×3 needs about
   67 million, roughly 1.5 s). If the limit is exhausted (possible for non-square machines, which vanilla does not have
   with beacons), `M` is taken from area: all such machines lie within a square of side
   `beacon width + 2r + 2(w − 1)` without the beacon's tiles, so `M ≤ ⌊(side² − beacon area) / (w·h)⌋` (17 for 3×3).
   The table marks this case as an estimate from area.
3. **Inserters.** A machine with a solid input must touch an inserter that puts into it, and a machine with a solid
   output an inserter that takes from it (the lab and rocket silo keep their products). That is `T` "touches". An
   inserter moves in one direction and touches at most two machines (direct insertion), so there are at least `⌈T / 2⌉`
   inserters, each at least 1 tile.

The bound is **strict for the chosen plan**: no blueprint with this plan's machines can be smaller. Another plan (other
modules, another beacon density) has another bound. It is **unreachable**: it ignores belts, pipes, poles and gaps, so
the gap `area / bound` never reaches 1. It measures the distance to ideal, it is not a target. The command checks
`bound ≤ area` on all scenarios and returns code `1` otherwise; `npm test` checks this on light scenarios.

**Tighter bounds worth considering** (not enabled, because they are either not strict or need a model):

- inserters by throughput, `⌈Σ solid flow / (2 × fastest inserter)⌉`: strict only for a given level of stack size
  research, so it needs a research level parameter;
- belts on the blueprint edge: at least `⌈flow / belt throughput⌉` belt tiles for every solid input and output of the
  factory;
- poles: at least `⌈area of machines and beacons / supply area of the largest pole⌉`.

## Catalog sweep

`src/sweep.ts` takes every product of `DatasetCatalog.listRecipes()` (197 items and fluids) as the target of a modular
book. By default it runs 0.1 and 1/s for the `yellow` and `red` option sets (4 × 197 runs). `--sweep-full` adds 10/s
with a deterministic safeguard: if the plan of the same set at 1/s has more than 200 machines, the item at 10/s is marked
as skipped because the plan is too large. A time-based safeguard would not do: the baseline must be the same between
runs.

Every cell gets a status: built, warning, unbuildable (`NO_BUILDABLE_BLOCKS`), validation error, exception or skipped.
`baseline.json` stores the status of every item, and the table groups refusal reasons by normalised text (catalog ID ->
`<id>`, numbers -> `#`). `compact-factory` mode on the whole catalog does not fit in a reasonable time, so it is only in
the reference set.

A full run takes a long time (well over 10 minutes on an i9-13900HX). Refusals (`unbuildable` and unsupported blocks)
finish within milliseconds. A few successful megabases at 1/s take 10–60 s, for example `spidertron`,
`power-armor-mk2`, `rocket-silo`, `satellite` and `fission-reactor-equipment`.

## Blueprints made by people

The `references.json` manifest (in git) describes each reference: `id`, source, product, declared output, belt tier and
modules. The blueprint strings themselves are in `.work/references/<id>.txt`, which is in `.gitignore`. For the strings
that are present, the scoreboard computes the same layout metrics through `BlueprintCodec` (there is no lower bound,
since that needs a plan). The scoreboard downloads nothing from the network.

## Maps

`--map` writes a PNG (sharp) with one square per tile: empty is dark, block area is blue-grey, block entities are
coloured by kind (machines light blue, beacons purple, inserters yellow, belts green, pipes teal, poles light), belts
between blocks are orange and other entities between blocks are red. A book is drawn block by block in a row.
