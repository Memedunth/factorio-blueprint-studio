# Test fixtures

Blueprint strings exported from Factorio (`.txt`) and facts measured in the game (`.json`). These are the source of truth
for the blueprint format: do not guess direction codes, field names or the JSON layout, decode a fixture and compare.

## Sets captured by a game scenario

`npm run fixtures:gen` captures `*.txt` and `*.json` pairs (`tools/fixture-gen/README.md`): the game itself places the
entities and exports the blueprint, and the JSON next to it holds its truth about positions, directions and footprints.
The default sets are `robots`, `rails`, `train`, `mining` and `energy`, checked by `tests/invariants/game-fixtures.test.ts`.

The `circuit` set (`npm run fixtures:gen -- --set circuit`) has not been captured yet, because it needs a game run.
`tests/invariants/row-fluid-reserve.test.ts` has a check for it that is skipped while the files are absent.

## `gleba-freshness/`: Gleba blueprints measured in the game

`<item>-<rate>.json.gz` is the `SpatialBlueprintIR` of our generator exactly as the stand measured it on game 2.1.28.
Do not regenerate them: with a newer generator the game measurement no longer describes them.

| Blueprint | Output in the game, of plan |
|---|---|
| `explosives-1` | 100 % |
| `plastic-bar-0.1-r2` (old variant) | 53 % |
| `chemical-science-pack-0.1` | 48 % |
| `rocket-fuel-0.1` | 4 % |
| `lubricant-0.1-compact`, `advanced-circuit-0.1`, `low-density-structure-0.1` | 0 |

## A factory that underdelivers in the game

`strained-cargo-wagon.json.gz` holds two `SpatialBlueprintIR` of our generator for red `cargo-wagon` 0.6/s, played in
Factorio 2.1.28: `failing` (81.7 % of plan with 0 validator errors) and `working` (101.7 %). Checked by
`tests/web/strained-lanes.test.ts`.

`strained-car.json.gz` holds two more for red `car` 1/s, played with unlimited supply: `first` (102.2 %) and `variant`
(89.7 % after 36,000 s). They are the blueprints that `tests/web/strained-lanes.test.ts` builds. Both files calibrate the
factory simulation (`tests/invariants/factory-simulation.test.ts`).
