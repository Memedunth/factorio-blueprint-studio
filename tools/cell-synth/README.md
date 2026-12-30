# Machine row cell synthesis (`tools/cell-synth`)

The tool searches, by deterministic enumeration, for a repeating cell of a machine row and writes it to the library
`packages/engine/src/stamps/cells/library.generated.ts`. The engine only reads the finished library: the enumeration is
not part of the engine's run time. The common stamp `CellRowStamp` expands a cell into a block; it is not registered in
`createDefaultStampRegistry`, so normal requests do not see it. At factory level the cells did not reduce the area.

```powershell
npm run cells:synth -- --class chem-pack-yellow-am2 --write
```

| Flag | What it does |
|---|---|
| `--class <id>` | a class from `classes.json` (repeatable); without it, all of them |
| `--node-limit <n>` | enumeration node limit (deterministic, not time-based) |
| `--out <file>` | where to write the library (the engine file by default) |
| `--write` | write the library. Without it the tool only reports. Nothing is written either if no cell was found or the library file changed after the run started (the run keeps a snapshot taken at start) |
| `--dry-run` | report only; the same as omitting `--write` (using it together with `--write` is an error) |
| `--ascii` | ASCII of the found block |

## What a cell is

A cell is a piece of a row `W` tiles long (the period) with `k ∈ {1, 2}` machines of each machine row. A cross-section of
the row is a stack of tracks from top to bottom: machine rows (`M`), inserter rows (`I`), belts (`B`), pole rows (`P`),
beacon rows (`K`, as high as a beacon) and pipe rows (`F`). A stack has 1 machine row or 2 mirrored ones that share
everything between them.

- **Body**: machines, inserters and poles of one period; belts run along the whole row.
- **Head and tail**: the left and right margins: straight inputs and outputs of belts, and merging two items onto one
  belt by side-loading (a T junction, as in `laneMerger`). Ports are recorded at lane level: side, row, item slot on the
  left and right lane, share of flow.
- **Slots, not recipes:** `in0…in{n-1}` are the solid inputs of the block by decreasing rate, `out` is the product. The
  library has no recipes or rates, only geometry and the catalog facts it was found with.

## Search space

| What | In the space? | Explanation |
|---|---|---|
| Mirrored rows with shared belts | yes | 1 or 2 machine rows; tracks between rows are shared |
| Long inserters across a belt (two belts on one side of a machine) | yes | the short one takes from the belt at distance 1, the long one from distance 2 |
| Two different raw materials on one belt (a lane each) | yes | T junction in the head: two side-loading feeds from opposite sides |
| Shared output belt of two mirrored rows | yes | each row puts onto its far lane |
| Pole in the gap between machines | yes | pitch `w + g`, `g ∈ {0, 1}`; a pole in the gap column of any row except belts |
| Pole in a free inserter slot, and a separate pole row | yes | |
| Direction of each belt (from the east or the west) | yes | decides which side the port is on and where the T junction is |
| Output onto the free lane of an input belt | yes, but the validator rejects it | a "mixed" belt: raw material is fed in the head onto one lane only (an empty stub behind the start of the belt makes the node a side-load rather than a turn), the product goes onto the other; in the tail a filter splitter takes the product to a port and the rest of the material to a dead end. `BeltRoutingRule` does not allow a product on a raw material belt (`BELT_FLOW_MIX`), so such cells fail the full validator. In class 1 they would not save area either (22 tiles per machine against 21) |
| Two items on one lane | no | depends on the feed ratio; the engine forbids it (`BELT_FLOW_MIX`) |
| Underground belts | no | all tracks in the body are parallel and never cross; in the head, junctions are separated by belt directions |
| Beacon rows (class 2) | yes | beacon positions in the period without overlap; every machine sees exactly `beaconCount` beacons counting neighbouring periods; end beacons and their poles are added beyond the ends of the row so that end machines see as many |
| Pipe row along machines (class 3) | yes | the pipe touches the face with the active fluid port (that face then has no inserters), the machine of the row is rotated `N` or `S`; one pipe row may be shared by two mirrored rows; the pipe enters from the left |
| Two or more fluid inputs, fluid outputs | no | one pipe row would touch several fluid boxes; underground pipes between ports would be needed |
| Pipe throughput | validator only | `fluidSegmentLimit` and capacity are checked by `ValidationPipeline` |
| Other poles (small, substation) and inserters | no | only those listed in `classes.json` (mass production pole for class 2) |
| Several output inserters per machine | per class | the smallest required number plus `extraOutputArms` from `classes.json` (class 3: +1, to spread the product over two lanes) |
| Row rotation, machines with different templates in one row | no | all machines in a row are identical; machine rotation is `N`, for fluids `N` or `S` |
| Two machine rows around a shared beacon row (class 2) | yes, but no candidates | the machine is left with one face with one belt at distance 1, so a long inserter (1.18/s) keeps up with neither cable (2.83/s) nor the "circuits + plastic" pair. With two rows class 2 yields no candidates |
| Port limit and routing inside the block | yes | a resource has at most `⌈flow / belt⌉` ports (the product of a pair of mirrored rows up to 2, a fluid 1). Extra ports are merged: the product by a T junction of a port pair, raw material by a comb of splitters (port on the top or bottom edge), fluid by a column of pipes with underground sections. The columns grow outward and count into the area; the connection to the block edge hops over inner columns with a chain of underground sections. A block over the limit is discarded (`CELL_PORT_LIMIT`) |
| Machines above `ceilMachineCount` | per class | `extraMachines` from `classes.json` (class 3: +1): an extra machine sometimes fills lanes evenly |

**Why class 1 cannot be `24×10`.** Two rows of 8 assemblers at pitch 3 around two shared belts have 4 lanes. An inserter
puts onto the far lane, so the top row puts the product on the south lane and the bottom row on the north one: that is 2
output lanes. With three raw materials this is 5 lanes for 4 places. The only way around it is to put two raw materials
on one lane (excluded, see above). Besides, at pitch 3 every face of a machine is taken by three inserters (two inputs
and an output), leaving no room for a pole. The smallest two-row stack in this space is 14 rows
(`output, I, M, I, belt, belt, I, M, I, output`), so the lower bound of the body is 14 · 3 / 2 = 21 tiles per machine
without margins.

## Traversal and determinism

1. Stacks are enumerated in increasing order of the block area lower bound, then by height and canonical string; mirror
   copies are discarded. The number of machines goes from `ceilMachineCount` to `+extraMachines`, each in a separate
   pass.
2. For each stack: beacon patterns, belt contents (one item, a pair of items, output or a mixed belt), inserters on each
   face (smallest number first), inserter slots, poles (a separate subproblem), belt directions, margins and port
   routing.
3. Pruning: the block area is at least `height × ⌈N / rows⌉ × machine width`. When the bound exceeds the best block
   found, the rest of the space cannot give a better one, and the enumeration is fully complete.
4. The limit is a number of nodes, not time, so a run on any machine gives the same file. Arrays are sorted, and the
   enumeration uses no randomness or clock.

The objective (lexicographic, on the probe block): area of the whole block (body, head and tail, port routing, number of
stacks with `L_max`), then the number of ports, entities, poles and finally the canonical string of the cell. Inserter
slots of one structure (stack, belt contents and directions, inserter plans) are assembled only when they give fewer
poles, so a tie on entities between them (a difference of a few tiles of trimmed belts) is decided by traversal order.

The initial bound is the smaller of two areas: the current stamp on the same block and the previous cell of the class
from the library, if it still passes all checks (facts of the current catalog, port limit, full validator). Both are
feasible solutions, so the search only looks for blocks that are no larger, and "the space was fully traversed" means
there is nothing better in it. The bound affects only the number of nodes, not the cell found.

**Poles** are a separate coverage subproblem (`src/poles.ts`), solved after the stack, inserters and beacons are fixed:
an exact search for the smallest set with its own counter, its own limit (200 thousand nodes) and a cache. A pole may
also stand in a free tile of a beacon row. If the subproblem was cut off by its limit, the search record has
`complete: false`.

**Refusals determined by the structure** (port limit, routing, overlap of margins or end beacons, beacon count, lanes)
are remembered for the structure with belt directions, and other slots of the same structure are not assembled again.
Candidates that pass the cheap check are run through the full `ValidationPipeline` in objective order, and the first one
with zero errors is taken.

## What is checked where

- **In the enumeration and in `npm test`** (`analyzeCell`, the same code): catalog facts (machine size, belt throughput,
  inserter speeds and reach, pole radius and wire, constants of the inserter model); collisions of body and margins; that
  every inserter takes from a belt with the required item or puts onto the output one; sufficient inserter speed (Hall's
  condition for shared inserters, `mixedInserterEfficiency`, busy output lane); lane loads and `L_max`; power coverage and
  wire connectivity on a strip of three periods without outside help.
- **Only by the validator and the in-game test stand:** lane flows with priorities (`LaneFlow`), steady state, warm-up
  time and the real speed of inserters in the game.

## Library record

Every cell stores the catalog facts it was found with and the search record: whether the space was traversed completely
or stopped by the node limit, how many nodes were visited, the best lower bound at the moment of stopping, the node limit
and pole subproblem statistics.

## Signature census

`npm run cells:synth -- --census` walks the catalog in book mode on four scoreboard option sets (`yellow`/`red` × 0.1 and
1 item/s) and groups blocks by the signature that `CellRowStamp` matches: machine, recipe category, solid and fluid
inputs, outputs, belt tier, beacons per machine. The report is `.work/census.json` (the directory is in `.gitignore`). If
catalog facts change, `tests/invariants/cell-library.test.ts` fails.
