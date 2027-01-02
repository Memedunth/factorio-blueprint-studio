# Factorio Blueprint Studio

**[Open the site](https://memedunth.github.io/factorio-blueprint-studio/)** · [Report a blueprint that does not work](https://github.com/Memedunth/factorio-blueprint-studio/issues/new/choose) · [Questions and ideas](https://github.com/Memedunth/factorio-blueprint-studio/discussions) · [Contribute](CONTRIBUTING.md)

A web application that turns a production goal, such as "30 iron plates per second", into a Factorio blueprint string
you can paste into the game. It chooses the recipes and machine counts, lays out machines, belts, inserters, pipes and
power poles, and checks the result before showing it. Everything runs in the browser; there is no server.

![Typing a goal of 10 electronic circuits per second, generating three workshops and joining them on one main bus](docs/media/demo.gif)

**Status:** public beta (0.1). It works, and most blueprint kinds were measured in the real game, but not every request
was: read [Known limits](#known-limits) first. Target game version: Factorio 2.1.28, base game and *Space Age*.

| City blocks with trains | Space ship |
|---|---|
| ![A field of railway city blocks that makes one production science pack per second](docs/media/city-block.webp) | ![A Space Age ship for Nauvis and Vulcanus](docs/media/ship.webp) |

## Example

Request: 30 `iron-plate`/s, yellow belts, steel furnaces, output as separate workshops.

| Result | Value |
|---|---|
| Machines | 48 steel furnaces |
| Input | 30 iron ore/s and 1.08 coal/s |
| Output | two belts of 15 iron plates/s |
| Blueprint | 24 × 30 tiles, 340 entities, a string of 3,025 characters (`0eNqdnWFv2zYQ…`) |
| Measured in the game | 30.000 iron plates/s (Factorio 2.1.28) |

The top of the blueprint, abridged, as the tests print it (`F` furnace, `i` inserter, arrows are belts):

```text
v.v......vv.vv.......v.v
>v<......v>v<v.......>v<
.v.......v.v.v........v.
.v.......>>>v<........v.
.v.........vv.........v.
.viFFiviFFivviFFiviFFiv.
.v.FF.v.FF.vv.FF.v.FF.v.
```

## What it can build

| Kind | What you get | In-game evidence |
|---|---|---|
| Belt factories | One compact factory, a main bus, or a book of workshops; optional modules and beacons | 117 of 117 dense factories; 30 of 37 very large ones |
| Malls | The items you choose, one machine and one limited chest each, on belts or on robots. You bring each material once, and the mall makes its own gears and circuits if you want | On belts: every chest of ten malls fills, the last one at most 9 % later than calculated |
| Balancers | Belt balancers of every size from 1 to 8 belts on each side, on belts of any colour, with what each one guarantees; 34 of the 63 sizes have full throughput for any belts | 81 of 81 designs on yellow, red and blue belts; a belt model checked every set of full inputs and open outputs |
| Mining | Ore fields and oil wells | 7 of 7 scenarios |
| Power | Steam, solar, nuclear and fusion plants | Each type measured |
| Robot factories | Machines fed by logistic robots | 6 of 6 scenarios |
| City blocks | A railway network with stations, signals, trains and schedules; 7 junctions, 6 styles | Part of the combinations |
| Space ships | Ships for the inner planets, Aquilo and promethium runs, with turrets, fuel and a schedule | 74 ships up to Aquilo and 69 promethium ships flown without losses |
| Map | Shows a map seed, reads the base you paste, places blocks beside it, puts pumpjacks on real wells and drills on real ore | Nauvis ore matches the game; other planets are approximate; 45 fields on the real ground of five maps: 44 give what the page says, one lacks four wells |
| Analysis | Reads any blueprint or book you paste: what it makes and needs, machine load, the bottleneck, materials and power | A calculation: within 1.5 % of the plans of 25 generated factories, spare machines counted, and within 0.5 % of 12 that were run with full belts |
| Upgrade in place | On the same page: better belts, inserters, assemblers and furnaces on the same tiles, with the rate before and after. Finds the smallest upgrade for a rate or the largest useful one | 24 upgrades: 17 give the stated rate, 7 give 6 to 9 % more; only names in the blueprint change, and what would break it is refused |
| Test run | Runs a generated belt factory or a pasted blueprint item by item without the game: time to the first product and to full speed, output against the plan, what starves first | A model. Against 126 blueprints measured in the game the mean error is half a point of the plan; 9 and 10 points in the worst two. Not for items that spoil or for recyclers |
| *Space Age* | Factories for Nauvis, Vulcanus, Gleba, Fulgora, Aquilo and a space platform | See below |

In the base game, all 184 items that have a buildable recipe produce a book of blocks at 0.1/s and 1/s.

The six *Space Age* science packs each build as one compact factory and as a main bus at 0.1/s. Five of them passed the
in-game test at 0.1/s in both layouts. The space pack was measured at 1/s, because at 0.1/s asteroid crushing is too
rare for a run to prove anything, and it was judged by a statistical test, not a fixed tolerance: 0.948/s and 0.965/s.
Cryogenic needs holmium plates from another planet; promethium needs biter eggs and quantum processors.

The site also shows belt lane load, materials, power, pollution, research and build order, imports FactorioLab links,
exports PNG images, and searches for a smaller layout for up to two minutes on request. It is in English and Ukrainian.

## Command line and library

The same engine without the site, for scripts, mods and other tools. With Node.js 22 or newer:

```bash
npx factorio-blueprint-studio "30 iron-plate/s" --ascii
```

It prints the blueprint string. `npx factorio-blueprint-studio analyse - < blueprint.txt` tells what any blueprint makes, needs and
lacks, like the Analysis page; `npx factorio-blueprint-studio upgrade - < blueprint.txt` prints it with better parts in the same
places. `npx factorio-blueprint-studio mcp` offers the same to AI assistants as an
[MCP server](packages/cli/README.md#mcp-server). As a library it is one call, `generateBlueprint({ targets: [{ item: 'iron-plate', ratePerSecond: 30 }] })`.
Options, the result and examples are in [`packages/cli`](packages/cli/README.md).

This describes the next release. Version 0.1.0 on npm has only the goal itself, `check`, `decode` and `items`, with `--layout`, `--belt`,
`--machine`, `--space-age` and `--surface`; `analyse`, `upgrade`, `mcp` and the other options come with the next version.

## How it works

The engine works like a compiler: stages exchange data only through four intermediate representations (IRs).

```mermaid
flowchart LR
  I[ProductionIntent] --> S[Solver]
  S -->|ProductionGraphIR| G[Segmenter]
  G -->|FactoryPlanIR| L[Stamps and composers]
  L -->|SpatialBlueprintIR| V[Validators]
  V -->|valid layout| C[Codec]
  C -->|ExportArtifact| W[Site: preview and string]
```

1. **`ProductionGraphIR`**: recipes, machine counts and material flows, from a linear program. *Space Age* requests use
   the HiGHS solver compiled to WebAssembly.
2. **`FactoryPlanIR`**: the graph split into blocks with input and output ports.
3. **`SpatialBlueprintIR`**: entities on an integer tile grid. Block templates ("stamps") compete by score, and
   composers route belts and pipes between blocks.
4. **`ExportArtifact`**: the encoded blueprint or book.

Package boundaries are enforced by ESLint and TypeScript project references. The engine imports neither React nor the
DOM and reads game data through an interface. The same request gives the same bytes on the same engine version; only the
optional two-minute search is limited by time.

**Rust and WebAssembly.** The slowest searches and validators were ported to Rust. The TypeScript versions remain as the
reference and as a fallback, and recorded cases check that both give the same results. The site loads three cores (route
search, validators and row layout); a fourth (railway traffic) serves offline tools.

**Offline foundry.** `tools/foundry` is a Python tool that searches for small repeating machine cells and for belt balancers
with the OR-Tools CP-SAT solver. It is not part of the site; the balancers it found are data that the site looks up.

## How correctness is checked

[Testing a layout compiler against the real game](docs/testing-against-the-game.md) tells the story behind this section.

- **In-game test stand.** `npm run verify:ingame` starts a real headless Factorio, imports the generated string, builds
  it, feeds the inputs and measures every output against the plan. The usual tolerance is 2.5 %; recipes with random
  results use a statistical one. Results, including failures, are in
  [`docs/in-game-results.md`](docs/in-game-results.md).
- **Validators.** Every blueprint is checked for overlaps, power coverage, belt and pipe connections, inserter
  throughput, the load of each belt lane, steady state and warm-up time.
- **Golden tests.** Known answers (30 iron plates/s needs 48 steel or 96 stone furnaces) and hashes of 15 complete
  blueprints must not change by accident. Codec tests use blueprints exported from the game.

## Running it

You need Node.js 22 or newer and npm. Rust is needed only for the production build and the WebAssembly cores.

```bash
npm ci
npm run dev          # the site at http://localhost:5173
```

Without the Rust cores the development site uses the TypeScript code: slower, same result.

```bash
npm run typecheck
npm run lint
npm test             # everything, about 15 minutes; see CONTRIBUTING.md for the short way
```

To build the cores and the production site, install [Rust](https://rustup.rs), then:

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.100 --locked
npm run kernel:web   # the three cores the site uses
npm run build        # the cores and the site, into apps/web/dist
cargo test           # the Rust tests
```

These commands need Factorio. For the first three, the free headless server is enough on Linux; your own copy is found by itself, or set
`FACTORIO_PATH`:

```bash
npm run verify:get-server                          # the free server, 60 MB from factorio.com
npm run verify:ingame -- --list                    # list scenarios, does not start the game
npm run verify:ingame -- --scenario iron-plate-30  # build and measure one scenario
npm run sprites:gen                                # game textures for the preview, from your own copy
```

`sprites:gen` also needs a prototype dump from the game, described in
[`tools/catalog-gen/README.md`](tools/catalog-gen/README.md). Its output is ignored by git. Without it the site uses
its own sprites.

## Project layout

| Path | Contents |
|---|---|
| `packages/ir` | Types only: the IRs, ports and diagnostics |
| `packages/data` | Recipe and entity data generated from the game's prototype dump |
| `packages/engine` | Solvers, segmenters, stamps, composers, validators, codec |
| `packages/solver-highs`, `packages/renderer` | The HiGHS solver adapter; the Canvas 2D renderer |
| `packages/cli` | [Command line and library for Node.js](packages/cli/README.md), one npm package |
| `packages/mapgen` | The Factorio map generator, from [FactorioTools](https://github.com/malte9799/FactorioTools) (MIT) |
| `apps/web` | The React site and its web workers |
| `crates/` | The Rust cores |
| `tools/` | [Test stand, benchmarks, data generators, offline searches](tools/README.md) |
| `tests/` | Golden, invariant, integration and site tests, game fixtures |
| `docs/` | [Architecture](docs/architecture.md), [results from the game](docs/in-game-results.md), [Gleba reference](docs/gleba.md), [roadmap](docs/roadmap.md) |

## Known limits

- Game data comes from 2.1.28, the current stable version. Some of the older measurements were made on 2.1.25, whose recipes
  and machines are the same.
- Mods, item quality as a goal and manual editing of blueprints are not supported.
- Blocks of a book joined port to port can fall short: one measured 2 processing units/s book delivered 1.125/s. Use the
  single factory or main bus for a complete plant.
- On Gleba, a main bus is proven in the game for the agricultural science pack, `electronic-circuit` (0.1/s, 1/s
  and 3/s) and `modular-armor` (0.1/s; for the first 30 minutes put the seed again into machines that have run out of it).
  `plastic-bar`, `copper-plate`, `sulfur`, `carbon-fiber`, `rocket-fuel`, `lubricant` and `low-density-structure` hold 0.1/s
  too. The site checks whether spoilable items stay fresh in a single factory or main bus, and reports, for example,
  `processing-unit` and `advanced-circuit`, which make nothing or almost nothing at 0.1/s. No message is not proof there: on red
  belts it is silent about `poison-capsule`, which made almost nothing in the game, and about `fast-inserter`, which stops in its
  second hour. `logistic-science-pack` needs hours to reach its rate. Try such a factory in a test world first. Most of the
  remaining items were not run in the game. 26 of 196 are refused as a main bus.
  The books of `jellynut-seed` and of both artificial soils start and keep their plan in the game at 0.1/s.
- Promethium factories can hatch biter eggs if the output stays blocked for more than about 30 minutes.
- Trains share a shortage by arrival order, not by the plan.
- Large factories can take hours of game time to reach their planned rate, and eight very large ones measured at 1/s stay at
  87 to 97 % of it, for example yellow `fluid-wagon` and red `rocket-silo`: see [the results](docs/in-game-results.md).

Open items are in the [roadmap](docs/roadmap.md), changes in the [changelog](CHANGELOG.md).

## Contributing

Bug reports are welcome, above all about blueprints that do not work in the game. Good places to start are the issues marked
[good first issue](https://github.com/Memedunth/factorio-blueprint-studio/labels/good%20first%20issue); translations and the
site need no knowledge of the engine. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup and the quick checks. Issues and pull
requests are welcome in English or Ukrainian.

## Licence

[MIT](LICENSE). Game data and third-party parts have their own owners: see [NOTICE.md](NOTICE.md).

Factorio and its assets belong to Wube Software. This project is not affiliated with or endorsed by Wube Software.
