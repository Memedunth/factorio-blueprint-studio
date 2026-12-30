# Contributing

Bug reports are the most useful contribution, above all "this blueprint does not work in my game".

## Reporting a blueprint that does not work

Please include:

1. the link from the address bar of the site (it holds the whole request) or the blueprint string;
2. the Factorio version, and whether *Space Age* is on;
3. what you expected and what happened: which machine stops, which belt is empty or full, after how many minutes;
4. a screenshot, if you can.

Large factories fill their belts for a long time. Wait until the warm-up time shown on the site has passed.

## Questions and ideas

Ask and suggest in [Discussions](https://github.com/Memedunth/factorio-blueprint-studio/discussions). Issues are for bugs and for
work that is ready to be done.

## Changing the code

You need Node.js 22 or newer and npm. Rust is needed only for the production build and the WebAssembly cores, a copy of
Factorio only for the in-game test stand. Setup and commands are in the [README](README.md#running-it).

```bash
git clone https://github.com/Memedunth/factorio-blueprint-studio.git
cd factorio-blueprint-studio
npm ci
npm run dev          # http://localhost:5173
```

A warning about `apps/web/wasm` is normal: without Rust the site uses the slower TypeScript code and gives the same result.

### Quick checks

The full `npm test` takes about 15 minutes, and you do not have to run it: CI runs everything on your pull request. Run the
part you changed:

| You changed | Run |
|---|---|
| Anything | `npm run typecheck` and `npm run lint` |
| Texts, translations | `npx vitest run tests/web/i18n.test.ts` |
| The site | `npx vitest run tests/web/app.smoke.test.tsx` and the test of your part in `tests/web` |
| The engine | `npx vitest run --changed origin/main` |
| A blueprint layout | also `npx vitest run tests/golden`: hashes of complete blueprints must not change by accident |

### Pull requests

Take an issue by leaving a comment on it, so two people do not do the same work. For anything larger than a small fix,
start a discussion first. Keep one topic per pull request and say how you checked it. A new contributor's first CI run waits for
a maintainer to approve it.

If you changed `crates/`, also run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test`.

Rules that reviews look at first:

- **Package boundaries.** `packages/engine` depends on `packages/ir` only: no React, no DOM. ESLint enforces this.
- **Determinism.** No `Math.random()` or `Date.now()` in the engine: the same request gives the same bytes.
- **No hard-coded numbers.** Belt speeds, crafting times and sizes come from the game data catalogue.
- **Proof.** A new layout needs a test that the validators report no errors and that the codec round trip is exact.
  A run on the in-game stand (`npm run verify:ingame`) is the final judge; say in the pull request if you could not run it.
- **Licences.** Do not copy code or blueprints from projects under GPL or AGPL, or without a licence. Ideas are fine.

## Adding a language

1. Copy `apps/web/src/i18n/en.ts` to `<code>.ts` and translate the values. Keep the keys and the `{placeholders}`.
2. Register the language in `apps/web/src/i18n/translate.ts`: `locales`, the names, the dictionary, the number format and the
   two special recipe names. `npm run typecheck` lists every other place that needs a translation, mostly `messages` in
   `apps/web/src/kinds`.
3. Item and recipe names come from the game, not from you. If you own Factorio, add the language code to
   `tools/sprite-gen/site-names.ts` and run `npm run names:gen -- --game "<Factorio folder>"`; if not, ask in the issue.
4. Run `npx vitest run tests/web/i18n.test.ts` and look at the site on a phone-sized window: long words break buttons.

Use the words players know from the game in your language.

## Documents

[Architecture](docs/architecture.md) explains how the engine works, [`AGENTS.md`](AGENTS.md) has the full working rules,
[`tools/README.md`](tools/README.md) lists the tools, and the [roadmap](docs/roadmap.md) says what is next. Code, comments and
documents are in English; issues are welcome in English or Ukrainian.

By contributing you agree that your contribution is under the [MIT licence](LICENSE).
