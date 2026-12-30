# fixture-gen — golden blueprints from the game

The script runs Factorio headless, places entities with a Lua scenario, makes a blueprint the way the game does
(`LuaItemCommon.create_blueprint` → `export_stack`) and writes a pair of files per set to `tests/fixtures/`:

- `<set>.txt` — the blueprint string as the game exports it;
- `<set>.json` — the game's truth about every entity of the blueprint: `entityNumber`, name, type, position in the world
  and in the blueprint, direction (`defines.direction` of 2.0, 16 values), rolling stock orientation, footprint taking
  direction into account (`LuaEntity.tile_width`/`tile_height`), prototype footprint and collision box. For rails there
  is also a table of which directions the game accepts for each rail kind.

## Running

An installed game is required (for the Steam version, Steam must be running). `tools/ingame-verify` finds the game
(`locateFactorio`, or the `FACTORIO_PATH` variable).

```powershell
npm run fixtures:gen                       # the default sets
npm run fixtures:gen -- --set <set>        # one set; the only way to capture a non-default one
```

The game works with an isolated data folder `tools/fixture-gen/.work/` (its own `config.ini`), like the
`tools/ingame-verify` stand: your saves, mods and settings are not read. The scenario's raw result is in
`.work/raw-result.json`. Two runs produce byte-identical files. Default sets and most others enable only the `base` mod;
`quality`, `platform` and `heavy` require Space Age.

The sets fix the format and coordinates, not the flow: the layouts do not necessarily work in the game.

## Default sets

| Set | Contents |
|---|---|
| `robots` | logistic chests with request sections and a storage filter, `roboport` |
| `rails` | the four 2.0 rail kinds in 16 requested directions |
| `train` | track, train stop, both signals, locomotive, cargo and fluid wagons with a schedule |
| `mining` | electric drill in 4 directions on ore, burner drill, pumpjack in 4 directions on oil |
| `energy` | offshore pump → boiler → steam engine; solar panel, accumulator and pole; reactor → heat pipes → heat exchanger → turbine |

## Sets captured on request

`circuit`, `signals`, `rail-geometry`, `train-limit`, `block-cap`, `quality`, `inserter-filter`, `platform`, `heavy`.

- `circuit` — a chemical plant with the condition `lubricant > 20`, a pole and ten pipes connected by red wires. Besides the
  format, the JSON holds `circuitLevels`: the content of the pipe, of the whole fluid network and the signal at the pole
  for two levels, and whether the chemical plant is disabled. The set has not been captured yet.
- `train-limit` — three stops on one track: without a limit (no key), with a manual limit of 2 (`manual_trains_limit`) and
  with a limit from a circuit signal (`control_behavior`: `set_trains_limit`, `trains_limit_signal`, `read_trains_count`,
  `trains_count_signal`), connected by a red wire to a constant combinator.
- `block-cap` — the shared city-block train limit as `packages/engine/src/railway/blockCap.ts` builds it. Two stops on one
  track (`set_trains_limit` from `signal-L`, `read_trains_count` on `signal-C`), each with a pole and a decider combinator
  with three conditions (`signal-K` in the stop's turn and `signal-C < 2`) that writes `signal-L = 1` to its stop over a
  green wire; next to the first one, a clock (a decider combinator with its output wired to its own input). The blueprint
  fixes the format of `decider_conditions` (the game omits the default `comparator: '<'`, `constant: 0` of a condition and
  `constant: 1` of an output, and writes an empty `else_outputs`) and the wire connector numbers.
- `platform` (game 2.1.28 with Space Age) — a real 12 × 25 platform with a hub (ammo request), tiles, a thruster, two
  asteroid collectors, a turret, a cargo bay, a belt and a schedule. `platformProbe` holds the platform mass, the tiles in
  the world, turret footprints and collector power draw. The game writes the hub's manual request sections into the
  blueprint as disabled (`active: false`), even when they are enabled in the hub.
- `heavy` (game 2.1.28 with Space Age) — a platform with a collector for two chunk kinds and a collector without a filter,
  gun turrets with a priority target list, with only "ignore others" and with no settings, a rocket turret with three
  targets, and railguns facing north and east.

## Rail sets with their own scenarios (JSON only)

- `npm run fixtures:gen:rail-overlaps` → `rail-overlaps.json`: every ordered pair of the 24 rail shapes at every even
  offset up to 8 tiles. One hex digit per offset (rows are `dty`, within a row `dtx`): 1 — the game places both rails,
  2 — they are connected, 4 — in one block, 8 — their segments overlap.
- `npm run fixtures:gen:rail-signal-clearance` → `rail-signal-clearance.json`.
- `npm run fixtures:gen:signal-places` → `signal-places.json`.
- `npm run fixtures:gen:fluid-wagon` → `fluid-wagon.json`: from which positions a pump reaches a stationary fluid wagon
  (both sides of the track, four rotations, a shifted wagon), which pump triples work at once, transfer duration and pump
  speed depending on how full the source is.
- `npm run fixtures:gen:stock-on-curves` → `stock-on-curves.json`: a train slowly drives a circle of all 24 rail shapes and
  two zigzags; the file holds the centre, orientation and the rails under the centre of each vehicle. Of all recorded
  ticks an even sample per rail kind and the samples with the largest deviation from the track axis are kept; the maxima
  over all ticks are in `recorded`. The rolling stock tolerances in `RailwayRule` are set from them.
- `npm run fixtures:gen:elevated-rails` → `elevated-rails.json` (game 2.1.28 with the `elevated-rails` mod): ends and
  neighbours of ramps and straight elevated rails, what the game allows next to and under them, and the longest bridge
  between ramps without supports.
- `npm run fixtures:gen:paved-track` → `paved-track.json`: track on concrete with a big electric pole and a lamp, exported
  with a chunk grid, and where the game places such a blueprint.

## Where things live

- **`lua/control.lua`** — the scenario. Lua API names are checked against `doc-html/runtime-api.json` of game 2.1.25.
- **`cli.ts`** — launches the game through `prepareWorkDir` and `runTestScenario` from `tools/ingame-verify/src/factorio.ts`.
- **`src/fixtures.ts`** — the format of the game truth and the matching of blueprint entities to world entities through a
  single offset.
- **`tests/invariants/game-fixtures.test.ts`** — decodes the strings with `BlueprintCodec`, checks centres, directions and
  footprints against the game's JSON (formula `x = tx + width / 2`) and keeps a snapshot of fields the codec does not yet
  understand.
