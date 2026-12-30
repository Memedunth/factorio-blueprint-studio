# Validator parity harness (`tools/validator-parity`)

Checks that the validators ported to Rust (`crates/validators`: `LaneFlowValidationRule`, `SteadyStateOverdrawRule`,
`BeltRoutingRule`, `WarmupTimeRule` and `ThroughputValidationRule` together with the fluid capacity check) give the same
verdicts, diagnostic codes, severity levels, entities, tiles and numbers as the TypeScript rules in `packages/engine`.

Records use the `FBSV` v3 format (`src/format.ts`, `crates/validators/src/replay.rs`): for each case, the input and six
outputs: lanes, steady state, belt routes, warm-up with the default limit (3600 s), warm-up with limit 0 (all split
findings before the blocks, so that those which do not become errors are checked too) and throughput. Messages of
`BeltRoutingRule` and `ThroughputValidationRule` are recorded as codes, kind and ID (item, recipe, port), and recording
checks that the shared texts (`validatorMessages.ts`) reproduce every message. Numbers that a message prints with
`.toFixed(3)` are compared to half of the last digit, others exactly; warm-up numbers to 1e-9.

The input format and codes are shared with the engine: `encodeValidatorInput` and `validatorKernelCodes.ts` in
`packages/engine/src/validators`. The engine calls these validators only with the `validatorKernel` option
(`EngineOrchestrator`); the WASM adapter is `tools/validators-wasm`, the scoreboard flag is `--validator-kernel`.
`npm test` does not require a Rust toolchain.

```bash
npm run validators:record   # write cases/*.bin.gz (scoreboard, test stand, rejected candidates, edge cases, catalyst loops)
npm run validators:record -- --only-loops   # only cases/catalyst-loops.bin.gz (src/catalystLoops.ts; vanilla and Space Age)
cargo test                  # Rust parity on all records (crates/validators/tests/parity.rs)
npm run validators:wasm     # wasm32 build and wasm-bindgen into .work/pkg
npm run validators:bench    # TS / native Rust / WASM in Node (median of 5 runs)
npx vite-node tools/validator-parity/src/passingConsumers.ts [-- --share 3]  # PassingConsumerRule warnings on the scoreboard and rows
```
