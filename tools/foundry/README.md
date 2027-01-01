# Foundry (`tools/foundry`)

An offline Python tool using OR-Tools CP-SAT. It searches for small repeating blueprint objects. The first model is the
cell of a machine row (the same space as the enumeration in `tools/cell-synth`), and this page is about it down to the results.
The second one lays [belt balancers](#belt-balancers). The result is an artifact with provenance in `artifacts/`. The foundry does
not change the engine library
(`packages/engine/src/stamps/cells/library.generated.ts`): a cell goes there only after an in-game test. No package and
not `apps/web` depend on the foundry.

```bash
cd tools/foundry
python -m venv .venv && .venv/bin/pip install -r requirements.lock
.venv/bin/python -m foundry.cells --class chem-pack-yellow-am2
.venv/bin/python -m foundry.cells --class ac-red-am3-b4 --rows 2
.venv/bin/python -m pytest
```

The oracle is a Node process (`oracle/src/server.ts` via `vite-node`), so `npm ci` is required in the repository root.

| Flag | What it does |
|---|---|
| `--class <id>` | a class from `tools/cell-synth/classes.json` (repeatable) |
| `--rows 2` | machine rows instead of the class ones (`1,2` for both) |
| `--bound <area>` | initial block area bound; by default the area of the library cell, or of the current stamp if there is none |
| `--time-limit <s>` | time limit of one CP-SAT solve (120 by default) |
| `--bucket-time <s>` | budget of the sequential phase per bucket (120 by default); a bucket over budget stays open with the model bound, and the status is at most `feasible` |
| `--workers <n>` | screening processes and CP-SAT threads (8 by default) |
| `--no-ties` | search only for strictly smaller area, without enumerating ties on the second and later criteria |
| `--dry-run`, `--ascii`, `--out <dir>` | do not write the artifact; ASCII of the block; another directory |

Checking artifacts with engine code:

```bash
npx vite-node tools/foundry/oracle/src/verify-cli.ts        # all artifacts/*.json
npm test -- tests/invariants/foundry-artifacts.test.ts      # the same within npm test
```

## How it searches

1. **Buckets.** Track stacks are enumerated as in the cell-synth enumeration (`foundry/stacks.py`; a test compares the
   set with `enumerateStacks` in TypeScript). A bucket is a stack × `k` machines per period × gap × number of machines.
   Its geometric lower bound is `stacks × height × periods × period width`.
2. **Screening.** Every bucket under the initial bound is a separate CP-SAT model (one thread per process). An infeasible
   model closes the bucket with a proof; for the others, the model optimum is a lower bound on the block area of the
   bucket.
3. **Evaluation.** Buckets with a solution are taken in increasing order of the bound. The oracle assembles the model
   solution with engine code (`buildCellMargin`, `analyzeCell`, `cellPorts`, `buildCellBlock`), and the best candidate
   also goes through the full `ValidationPipeline` (via `CellRowStamp`, as in the enumeration). After evaluation the
   structure is removed from the model with a cut.
4. **End.** When the bound of every open bucket exceeds the area found, that area is proven smallest (`optimal`). If some
   bucket was not closed within the time limit, the status is `feasible` with a lower bound; without a cell it is
   `infeasible` (a proof that the space under the initial bound has no cell) or `unknown`.

## Model (`foundry/model.py`)

What the enumeration decides by branching and `analyzeCell` checks is expressed in the model as variables and
constraints:

| What | In the model |
|---|---|
| Belt content | one item, a pair of items (a T junction needs rows above and below the belt), product |
| Belt direction | a variable; sets which side the T junction and the straight inputs and outputs are on |
| Inserters | at most one per face column: type by reach (1 or 2 tiles), role, belt; the same for all machines of a row; every belt has an inserter |
| Speeds | Hall's condition for every subset of inputs (`mixedInserterEfficiency` for a pair); output inserters from 1 to the smallest required number plus `extraOutputArms`, with a total speed not below the product |
| Raw material lanes | share of an item's flow taken by each belt × machines per row ≤ belt throughput (lane throughput for a pair); for two rows, products of integer variables |
| Product lanes | lane load ≤ half a belt; busy lane (`busyLaneShare`) for an inserter faster than `busyLaneTransferRate` |
| Stacks | the number of stacks is a variable; lane constraints apply to the machines per row of this choice |
| Beacons | positions in `K` rows without overlap across period repeats, exact count for every machine including neighbouring periods |
| Poles | in `P` rows, free `I` slots, beacon rows and gap columns; ≤ 6 per period; coverage of machines, inserters and beacons on a strip of three periods without outside help; wire connectivity by lazy cuts |
| Margins | width 2 if there is a T junction on the side; tiles of T junctions, straight inputs and outputs and pipes do not overlap |
| Dead end | a raw material belt cut off behind the intake in the outer column of the body does not face the T junction of the neighbour (`CELL_BELT_END`) |
| Area | `stacks × height × (margins + periods × width + routing columns)`; routing columns are a lower bound: a resource above `⌈flow / belt⌉` ports (product of two rows 2, fluid 1) adds 1 column (product T junction, pipes) or 2 (raw material comb) |

The objective is area × 1000 + inserters + poles. Ports, entities and the canonical string (`CellObjective`) are compared
among the evaluated candidates of the smallest area.

**How the foundry space is wider than the enumeration space.** The enumeration takes only inserter plans with the
smallest number of inserters per row; the foundry takes any. So the enumeration's cells lie in the foundry space (test
`test_library_cell_lies_in_model_space`), and a "none exists" proof by the foundry is stronger. The mixed belt (product
on the free lane of a raw material belt) is not in the model: the validator rejects every such cell (`BELT_FLOW_MIX`), so
it cannot give a solution.

**What the model does not describe, and what catches it.** Port routing beyond the lower bound (spacer columns, a comb
past the edge), end beacons beyond the ends of the row and the full validator are computed by the oracle. Cuts after
evaluation: the evaluated structure (belt contents and directions, stacks, which rows use which belts, beacons) is removed
from the model; inserter slots and poles of one structure are considered equivalent in area, the same assumption under
which the enumeration calls its space fully traversed. A validator rejection not determined by the structure removes only
that solution (up to 5 times per structure; after that the whole structure, and the status is at most `feasible`).

**Model defects.** The model promises that `analyzeCell` and the engine margins raise no findings and that the block area
is not smaller than the model area. Otherwise it is a model defect: the `modelErrors` and `lowerBoundViolations` counters
in the provenance, and `verify.ts` rejects artifacts with defects.

## Artifact

`artifacts/<class>.json` is a `CellDefinition` (as in `cellLibrary.ts`) with a `provenance` field: model version, solver
and its version, catalog version, status (`optimal` / `feasible` with `lowerBoundArea`), areas for comparison (stamp,
library), space, time, search counters and `stand`: `"pending"` until the cell has been run in the game, then the result
(`"passed: …"`). If there is no cell, it is `{ "kind": "no-cell", … }` with the same provenance. The foundry search is
not deterministic (parallel CP-SAT): the repository stores the result, not the run.

## In-game test stand

Every artifact has a stand scenario `foundry-<probe>` (`cellProbes` in `tools/ingame-verify/src/scenarios.ts`): the engine
builds the probe block with the cell from the artifact file, without writing it to the library. A new foundry run resets
`stand` to `"pending"`; after the in-game test the result is written to that field by hand.

```bash
npm run verify:ingame -- --scenario foundry-plastic-yellow --warmup-ticks 108000 --measure-ticks 216000
```

## Tests

`pytest` does not start Node: `tests/fixtures/probes.json` holds the oracle's `probe` answers (update after changing the
catalog or classes with `python -m foundry.fixtures`), and `tests/fixtures/stacks.json` is the set of stacks produced by
the TypeScript `enumerateStacks` (recorded once; the test keeps the foundry enumeration identical).

## Results (model `cells-1`)

| Class | Library (enumeration) | Foundry | Foundry time | Status | In-game test |
|---|---|---|---|---|---|
| `chem-pack-yellow-am2` | 364 (50 s) | 364 | 15 s | `optimal` | OK, −0.4% |
| `plastic-yellow-chem` | 494 (16–33 s) | 456 | 1.9 s | `optimal` | OK, +0.0% |
| `ac-red-am3-b4 --rows 2` | none (no candidate after 26.5 min) | 665 | 67 min (first cell after 4 min) | `feasible`, bound 494 | OK, +5.0% |

Measured in a 4-core container with 8 threads.

## Belt balancers

```bash
.venv/bin/python -m foundry.balancers --size 4-4 --size 4-8 --minutes 10 --ascii    # search; goes on from the last run
.venv/bin/python -m foundry.balancers --improve --size 6-5 --minutes 10             # shrink the large designs that are known
.venv/bin/python -m foundry.balancers --prove --minutes 10                          # raise the area bounds
.venv/bin/python -m foundry.balancers --publish                                     # check all designs and write the data
```

The designs go to `packages/data/src/generated/balancerDesigns.json`, each with the model version, the solver, the number of
splitters, the status and the area bound. Graphs and layouts of the search itself stay in `.work/balancers.json`, which git
ignores; without it a run starts from the published designs. As with cells, the repository stores the result and not the run: the search is limited by time. No design, code or
result of another project went into it; the only idea from outside is the Beneš network, a textbook graph.

**1. Splitter graphs** (`splitter_graph.py`, `splitter_search.py`). A graph of splitters and belts is checked by a belt model
without tiles: a belt holds a little flow and passes back pressure, a splitter moves what both sides allow and divides it equally.

- Small graphs come from annealing: a fixed number of splitters is joined at random, and two belts swap ends until all shares are
  equal and every cut is wide enough. The smallest number of splitters that gives a graph wins.
- Large graphs come from networks of 2, 4 or 8 lines. Lines left over return to free inputs, and then splitters are taken out one
  by one while the promise holds.
- A splitter may take one belt first. Only loops need it, where a return and new items would hold each other back.

**2. Tiles** (`balancer_layout.py`, `balancer_search.py`). Every tile holds a belt, an end of an underground belt or half a splitter,
and the label of the splitter that its flow goes to. CP-SAT finds the directions.

| What | In the model |
|---|---|
| Belts | every belt has exactly one feeder, so nothing is side-loaded and the two lanes never mix |
| Underground belts | the reach of yellow ones; no other end on the same line in between, whatever its direction |
| Closed splitter side | faces an empty tile inside the box, or one that takes nothing; never the outside, where a belt may lie |
| Ports | inputs in neighbouring columns of the bottom row, outputs in neighbouring columns of the top row |

Up to seven splitters every box is tried in order of area, at most two columns wider than the belts. An infeasible box is a proof,
so the first layout is the smallest one of its graph: status `optimal`. That is said of the graph and not of the size: another graph
of the same size may fit a smaller box. Larger graphs start as a loose layout, stage by stage, with the returning belts of loops
at the side. Then windows of 4 to 11 rows or columns are laid anew, one row lower, until the time is over: status `feasible`, and
`areaBound` says how far `--prove` got (without it, only the tiles of the splitters). A layout that
runs backwards, turned half round, also serves the opposite size.

**Proof.** `tests/invariants/balancer-proofs.test.ts` checks every promise again with a model of its own that reads only the tiles,
over all sets of full inputs and open outputs, from empty and from jammed belts. A second model moves single items and checks the equal
shares once more.

**Inputs that stand still.** A splitter that takes the returning belt first can stop the belt beside it. Such a graph is used only if
there is no other: today in 8 → 7, where one of eight full inputs does not move (`stopsInput`). The page says so.

**What the model does not know.** The promise of full throughput is about an even flow. In a model of single items some sets of belts
lose a part of it, even in textbook graphs such as 4 → 4, and how much depends on how the splitters of the game take turns when one
side is blocked. In the game it is far less than that model fears: for each design with this promise the three sets of belts that lost most
in it were built on yellow, red and blue belts (`balancers-yellow-sets` and so on). 95 of the 96 pass more than 99.9 % on every colour; 2 → 5
passes 97.6 % on yellow and 97.2 % on blue belts from both belts in to the third and fourth out. All other promises hold in the game too: see [the results](../../docs/in-game-results.md#balancers).

### Results (model `balancers-1`)

Box of every design, width × height. Bold: full throughput for every set of belts. A mark `…` means that the size of the box is not
proved to be the smallest for its graph.

| In \ out | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
|---|---|---|---|---|---|---|---|---|
| 1 | – | **2×3** | **4×4** | **4×2** | **5×7** | **6×4** | **8×4** | **8×3** |
| 2 | **2×3** | **2×1** | **4×6** | 4×2 · **6×3** | 5×7 · **9×25…** | 8×4 · **8×13…** | 9×4 · **9×17…** | 8×3 · **8×7…** |
| 3 | **3×3** | 3×2 · **3×8** | 5×6 · **5×7** | 4×5 · **5×6** | 7×11… | 7×5 | 8×5 | 8×4 |
| 4 | **4×3** | 4×2 · **4×6** | 4×8 | 5×5 · **5×6** | 9×15… | 8×11… · **10×25…** | 9×11… | 8×4 · **8×14…** |
| 5 | **6×3** | 5×3 · **5×8** | 5×7 | 5×6 | 7×18… | 8×14… | 9×10… | 8×8… |
| 6 | **7×3** | 6×3 · **8×5** | 8×5 | 8×4 | 12×21… | 8×10… | 9×15… | 8×8… · **8×20…** |
| 7 | **7×4** | 7×4 | 8×5 | 9×4 | 11×20… | 9×13… | 9×15… | 8×10… |
| 8 | **8×4** | 10×3 · **8×8…** | 8×7 | 8×5 · **8×15…** | 12×19… | 10×15… | 9×15… | 8×10… · **8×19…** |

That is 81 designs for all 63 sizes, two of them (1 → 2 and 2 → 1) older than the search; 34 have full throughput for
every set of belts, and 49 boxes are proved. The whole search took 2 h 25 min with two workers on a shared 4-core machine, attempts
that failed included. For the sizes without a bold entry it found no graph, or found one and could not lay it in time. The boxes of
5, 6 and 7 outputs are loose, 6 → 5, 7 → 5 and 8 → 5 most of all: `--improve` goes on from there.
