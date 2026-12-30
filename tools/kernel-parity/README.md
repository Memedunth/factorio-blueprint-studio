# Kernel parity harness (`tools/kernel-parity`)

Checks that a module ported to Rust (`crates/kernel`) gives the same output as the TypeScript module, and measures both.
The ported module is the route search of the compact composer: `CompactCorridor.search` together with `findRoute` and
`SearchArena` (`packages/engine/src/assemblers/compactCorridor.ts`, `compactSearch.ts`).

The harness plugs a recording session in through the `EngineOrchestrator` constructor. It receives state deltas from
`CompactCorridor` and records the inputs and outputs of the TypeScript search. The blueprint hash with recording matches
a normal run.

```bash
npm run kernel:record                       # write cases/<scenario>.bin.gz (4 scoreboard scenarios)
npm run kernel:record -- --landing-gaps research1-yellow-compact   # only corridors of the landing-gaps mode
cargo test                                  # Rust parity on all records (crates/kernel/tests/parity.rs)
npm run kernel:wasm                         # wasm32 build and wasm-bindgen into .work/pkg
npm run kernel:web                          # the same for the site: wasm-bindgen --target web into apps/web/wasm
npm run kernel:bench                        # TS in the engine, native Rust, WASM in Node; median of 5 runs
```

`cargo test` replays all records. `kernel:bench` checks the same records through WASM. The integration test in `npm test`
runs only if a WASM build is present. Running the tests normally does not require Rust.

## Data interface

The kernel does not call JavaScript. The corridor state is six flat `Int32Array`s (one entry per tile; underground runs
and fluid walls four per tile), the search uses `Int32Array` and `Float64Array` words, the output is an `Int32Array`. The
layout is described in `src/format.ts`. Word indices come from `packages/engine/src/assemblers/routeKernel.ts`. In Rust
this layout is read by `crates/kernel/src/route.rs` and `replay.rs`.

- Resource strings and owner objects (reservations, exits, request owners) are interned into integer IDs in order of
  first appearance.
- The router passes bundles and the conflict history as sparse arrays of indices and costs.
- The search budget is the smallest remainder in the `SearchBudget` chain; the kernel returns how many expansions were
  spent and whether the budget ran out (TypeScript then throws `COMPACT_ROUTING_BUDGET`).

A record stores the corridor state as changes from the previous search of the same corridor, so the files are small
(3.7 MB gzip for 8,755 searches). Replay in Rust and WASM applies the changes before each search in the same format.

## What is compared

For every search: status (found, no route, budget exhausted), number of expansions, source and target index and all tiles
of the route. Costs are added in the same order and the heap is the same binary heap with the same tie rules, so the
match is bit for bit.
