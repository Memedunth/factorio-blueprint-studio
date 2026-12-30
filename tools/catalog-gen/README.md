# catalog-gen — the data catalog from a Factorio prototype dump

The script turns `data-raw-dump.json` into a compact catalog, `packages/data/src/generated/*.json`.
It is not part of the application runtime: the repository holds only the result.

## 1. Take a dump

The game writes the dump to `<write-data>/script-output/data-raw-dump.json` (on Windows, `%APPDATA%\Factorio\script-output`).
To get only base into the dump, run with a separate mod folder. This does not touch your mods or saves.

1. Create an empty folder, for example `C:\temp\mods-vanilla`, and put `mod-list.json` in it:

   ```json
   {
     "mods": [
       { "name": "base", "enabled": true },
       { "name": "elevated-rails", "enabled": false },
       { "name": "quality", "enabled": false },
       { "name": "recycler", "enabled": false },
       { "name": "space-age", "enabled": false }
     ]
   }
   ```

2. Run the game (for the Steam version, Steam must be running). It loads the prototypes and exits:

   ```powershell
   & "C:\Games\Steam\steamapps\common\Factorio\bin\x64\Factorio.exe" --dump-data --mod-directory "C:\temp\mods-vanilla"
   ```

3. Copy the dump to `tools/catalog-gen/dumps/base-<version>/data-raw-dump.json`. The `dumps/` folder is in `.gitignore`:
   a raw dump weighs 14–30 MB.

## 2. Generate the catalog

```powershell
npm run catalog:gen -- --dump tools/catalog-gen/dumps/base-2.1.25/data-raw-dump.json --label base-2.1.25 --out packages/data/src/generated/vanilla-base.json
npm run catalog:gen -- --dump tools/catalog-gen/dumps/space-age-2.1.25/data-raw-dump.json --label space-age-2.1.25 --out packages/data/src/generated/space-age.json
```

A Space Age dump is taken the same way, with `elevated-rails`, `quality`, `recycler` and `space-age` enabled. Both
datasets are committed; the website loads the Space Age one only through a dynamic import (`loadSpaceAgeCatalog`).

After updating the game version, also regenerate the generator's test fixture:

```powershell
npm run catalog:gen -- --dump tools/catalog-gen/dumps/base-2.1.25/data-raw-dump.json --excerpt tests/fixtures/data-raw-excerpt.json
```

## 3. Verify

```powershell
npm test
```

- `tests/invariants/catalog-generator.test.ts` tests the generator on an excerpt of a real dump. If a dump is present in
  `dumps/`, the test compares both committed JSON files with a fresh run and recomputes the Space Age facts (fuel,
  surfaces, machine bonuses) from the raw dump. `tests/invariants/space-age-catalog.test.ts` checks the committed Space Age
  catalog without a dump.
- `tests/invariants/catalog-parity.test.ts` compares the catalog with the hand-written `VanillaSubsetCatalog`.
- `tests/invariants/blueprint-bytes.test.ts` catches any change to finished blueprints.
- Planner gate for Space Age: `npm run bench:solver:space-age -- --dataset packages/data/src/generated/space-age.json`
  (without `--dataset` the script looks for `tools/catalog-gen/dumps/space-age-2.1.25/space-age.json`).

## Where things live

- **`src/transform.ts`** — a pure transformation with no file access. It takes only facts from the dump:
  - recipes with `categories`, buildings with `crafting_categories`, footprints from the collision box, fluid connections,
    modules, beacons, belts, inserter parameters, fuel, `emissions_per_minute`, parameters of generators, boilers, solar
    panels, accumulators and reactors, fluid heat capacity, technologies (`unlock-recipe`, prerequisites, `unit`,
    `research_trigger`) and planet surface properties.
  - Schema 3: drills (`mining`: speed, categories, area from `resource_searching_radius`, output tile from
    `vector_to_place_result`), resources (`resources`), heat buffers and connections (`heat`), the offshore pump
    (`offshorePump`), robots (`robots`), `roboport`, chests (`container`), railway (`railway`: rails from `rails` of visible
    `rail-planner` items, stops, signals, rolling stock) and technology effects other than recipe unlocks (`effects`).
    Railway and robots are kept apart from `entities`, so the engine's set of buildings stays the same. A fluid connection
    with `positions` (one point per direction, as on a pumpjack) is read from the first point. Localised names and
    descriptions are not included: technologies and entities appear by ID only.
  - Optional fields: item fuel kinds (`fuel_categories`), surface conditions of buildings and railway, deposit resources and
    offshore pump fluids of planets (from `map_gen_settings.autoplace_settings`), Aquilo heating, the platform
    (`surfaces`), `heating_energy`, spoilage, quality levels (`qualities`), `allow_quality`, inserter stacks and
    `change-recipe-productivity` effects (the recipe in `target`, the change in `modifier`), plus the rail support, rail
    ramp, elevated rails, platform hub and cargo bays.
  - Only for dumps with `space-connection` (so vanilla is unaffected): turrets and walls, ammunition (`ammo`), thruster,
    asteroid collector, hub and cargo bay capacity, and the `space` section: foundation tile, drag constants, asteroids,
    routes and orbits. Drag constants are read from `space_platform_acceleration_expression`; a different form of the
    expression is a generator error rather than a silently wrong speed. Dumps of 2.1.25 and 2.1.28 give the same dataset.
  - Things gathered on a surface (`gatheredItems` of planets and platforms): harvests of plants sown by the agricultural
    tower, if the tower and the plant can be placed on the surface and the map generates a tile from the plant's
    `tile_restriction`; fish among map entities; all visible asteroid chunks, if an asteroid collector can be placed.
  - Prototype order from the dump is preserved, because the solver's plan depends on recipe order; new lists built from
    dump records (planet resources and fluids, quality multipliers) are sorted.
- **`packages/data/src/vanillaProfile.ts`** — editorial choices: layout roles, disabled alternative recipes, the research
  pseudo-recipe, inserter throughput and deliberate deviations from the dump.
- **`buildingTypes`** in `transform.ts` — the list of prototype types that enter the catalog. A building must also be
  placed by a visible item (`place_result`). `railwayTypes` and `robotTypes` do the same for `railway` and `robots`.
- **`IGameDataCatalog`** exposes the schema 3 data except railway (`DatasetCatalog`,
  `tests/invariants/catalog-energy-ir.test.ts`); raw dataset values are checked by
  `tests/invariants/catalog-railway-energy.test.ts`.
