# Foundry (`tools/foundry`)

An offline Python tool using OR-Tools CP-SAT. It searches for small repeating blueprint objects; the first model is the
cell of a machine row (the same space as the enumeration in `tools/cell-synth`). The result is an artifact with
provenance in `artifacts/`. The foundry does not change the engine library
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
