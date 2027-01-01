# Tools

Nothing here is part of the site. Run every command from the repository root.

| Folder | What it does | Main command | Needs |
|---|---|---|---|
| [`ingame-verify`](ingame-verify/README.md) | Builds blueprints in the real game and measures their output | `npm run verify:ingame -- --list` | Factorio |
| [`simulate`](../docs/architecture.md#factory-simulation) | Runs a request or a blueprint string without the game: output against plan, what starves and why | `npm run simulate -- "1 logistic-science-pack/s"` | |
| [`engine-bench`](engine-bench/README.md) | Area, entities and time of the engine on reference requests | `npm run bench:engine` | |
| [`catalog-gen`](catalog-gen/README.md) | Game data for `packages/data` from a prototype dump | `npm run catalog:gen` | Factorio dump |
| [`fixture-gen`](fixture-gen/README.md) | Reference blueprints for `tests/fixtures`, exported by the game | `npm run fixtures:gen` | Factorio |
| `mapgen-data` | Map rules and building sizes for the Map page | `npm run mapgen:data` | Factorio |
| [`sprite-gen`](sprite-gen/README.md) | Local texture atlas from your own game, and item names | `npm run sprites:gen` | Factorio |
| `own-sprites` | Blender models of the site's own sprites and the atlas build | `blender --background --python render_set.py -- all` | Blender |
| [`row-composer`](row-composer/README.md) | Searches row workshops and writes the row library | `npm run rows:probe` | Rust |
| [`rail-junctions`](rail-junctions/README.md) | Designs and measures railway junctions | `npm run rail:junctions` | Rust, Factorio |
| [`cell-synth`](cell-synth/README.md) | Exhaustive search of machine cells | `npm run cells:synth` | |
| [`foundry`](foundry/README.md) | The same search with a constraint solver, and the search for belt balancers | see its README | Python |
| [`kernel-parity`](kernel-parity/README.md), [`validator-parity`](validator-parity/README.md) | Recorded cases that prove Rust and TypeScript agree | `npm run kernel:record` | Rust |
| `kernel-wasm`, `validators-wasm` | Build and load the Rust cores | `npm run kernel:web` | Rust |
| `factoriolab-hash` | Identifier table for FactorioLab links | `npm run factoriolab:hash` | |

`.work/` folders hold local results and are ignored by git.
