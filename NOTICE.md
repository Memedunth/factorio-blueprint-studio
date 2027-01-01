# Notices

The code, documentation and original artwork of this repository are under the [MIT licence](LICENSE). The parts below are not.

## Factorio game data: Wube Software

Factorio, its name and its content belong to [Wube Software](https://www.factorio.com). This project is not affiliated
with or endorsed by Wube Software. The MIT licence does not cover the following files, which hold numbers, identifiers,
formulas and short names generated from the game:

| Files | Contents |
|---|---|
| `packages/data/src/generated/{vanilla-base,space-age,building-footprints}.json` | Recipes, entities, items and technologies: identifiers and numbers |
| `packages/mapgen/data/*.json`, `packages/mapgen/src/gradients.ts` | Map generation formulas and the noise table |
| `apps/web/src/i18n/locales/*/names.json` | Short names of items, fluids, buildings, recipes and technologies |
| `apps/web/public/game-sprite-plan.json` | Paths and coordinates of textures inside a player's own game folder |
| `tests/fixtures/` | Test data exported from or measured in the game |

The repository contains no graphics or sounds from the game. The sprites in `apps/web/public/own-sprites/` were drawn for
this project from its own Blender models. A player who owns the game can load the original textures from their own
Factorio folder; the browser reads them locally and sends them nowhere.

If you represent Wube Software and want something changed or removed, please open an issue.

## Belt balancers

The designs in `packages/data/src/generated/balancerDesigns.json` are results of this project's own search
(`tools/foundry`), and each record says with which model and solver it was found. No blueprint, book, code or result of other
projects or players was used for them. They are under the MIT licence like the rest of the repository.

## Third-party code

| Part | Source | Licence |
|---|---|---|
| `packages/mapgen/src` | [FactorioTools](https://github.com/malte9799/FactorioTools), © 2026 Malte Hilpert | MIT, `packages/mapgen/LICENSE.factoriotools` |
| `apps/web/src/share/factorioLab` | [FactorioLab](https://github.com/factoriolab/factoriolab) | MIT, `apps/web/src/share/factorioLab/LICENSE.factoriolab` |

Licences of the npm packages and Rust crates that the site ships are collected at build time into
`third-party-notices.html`, linked in the footer of every page.
