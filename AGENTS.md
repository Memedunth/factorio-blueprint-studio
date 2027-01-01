# Working rules

For everyone who changes this repository, people and coding agents alike. Start with
[docs/architecture.md](docs/architecture.md); setup and pull requests are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Boundaries

- `packages/ir` holds types only. It is the contract between all parts: propose a change in an issue before you make it.
- `packages/engine` imports only `packages/ir`: no React, no DOM, no Node modules. Game data comes through
  `IGameDataCatalog`.
- `packages/cli` assembles the engine for Node.js. It never imports `apps/web`, and its public types name no `@fbs/*` package.
- Nothing imports `tools/`. The Rust crates do not depend on the TypeScript packages.

## Layout rules

1. Layout code uses integer top-left tiles `(tx, ty)`. Only `BlueprintCodec` converts to centres.
2. Take sizes, occupied tiles and fluid ports from the prototype helpers with the direction. Do not write `width` or `height`
   into a stamp.
3. Do not guess the blueprint format. Decode the strings in `tests/fixtures/` first.
4. Power poles are part of the repeating pattern of a stamp.
5. No `Math.random()`, no `Date.now()`, no dependence on hash order in the engine and the crates. The same request gives the same
   bytes.
6. Belt speeds, crafting times and recipes come from the catalog, never from literals.
7. New layouts and checks are new classes (`StampRegistry`, `ValidationPipeline`), not new branches in shared code.

## Tests

- Look at the drawing: `renderGridToAscii(blueprint)` prints a layout in a test. Check belt directions, inserters and poles
  before you trust it.
- A new stamp or composer needs a test that `ValidationPipeline` reports no errors and that `BlueprintCodec` decodes its own
  output to the same entities.
- `tests/golden` holds known answers and hashes of complete blueprints. Changing one is a deliberate decision: say in the pull
  request what changed, before and after, and why.
- Size budgets in tests may go down freely. Raising one needs a reason and a run on the in-game stand.
- The stand (`npm run verify:ingame`) is the final judge of a layout. It needs no bought game: on Linux `npm run verify:get-server`
  downloads the free headless server. If you cannot run it, say so.

## Before you finish

```bash
npm run typecheck
npm run lint
npm test
```

For `crates/` also `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test`.

Do not copy code or blueprints under GPL or AGPL, or without a licence.
