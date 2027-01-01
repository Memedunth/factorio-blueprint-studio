# @fbs/mapgen

A Factorio map generator: from a seed and map settings it computes tiles, ore, oil wells, cliffs, forests and enemy bases.
It runs in the website's Worker and in tools, and imports no other packages.

## Origin of the code

`src/*.ts` is copied from [FactorioTools](https://github.com/malte9799/FactorioTools), `packages/mapgen/src`, commit
`2acbb504ec1c79425785b0bf3ef240b8f3648470`, MIT licence (© 2026 Malte Hilpert, text in `LICENSE.factoriotools`).
Our changes are only ESLint fixes (four ternary expressions in `cliffs.ts`, a `const` in `surface.ts`).

## Data

| File | Version | Source |
| --- | --- | --- |
| `data/2.1.json` | 2.1.28 | `npm run mapgen:data` from the installed game |
| `data/2.0.json` | 2.0.77 | FactorioTools, the same commit |

The map formulas and numbers in `data/` belong to Wube Software: MIT does not cover them. Two expressions differ between
2.0.77 and 2.1.28 (`starting_resources_lake_mask`, `resource_autoplace_all_patches`), so starting ore lies differently in
2.1. The game keeps the map of already generated chunks, so a map started in 2.0 remains a 2.0 map near the start.

## Comparison with the game

`npm run mapgen:surfaces` records areas from the game into `tests/fixtures/mapgen-nauvis.json.gz`, and
`tests/invariants/mapgen.test.ts` compares the generator with them. On Nauvis all ore matches, including amounts;
0.1–0.7 % of tiles (grass, sand) and up to 5 water tiles per 256 × 320 area differ. Of 161 oil wells in 12 maps, 6 are missing in the game,
most of them at a shore. Of 8,806 tiles on which a cliff leaves no room for a building, `cliffFoot` misses 11 and adds 34.

`npm run mapgen:surfaces -- planets` compares other planets. Known differences: some of the stone on Gleba, some of the
scrap on Fulgora and some of the wells on Aquilo.
