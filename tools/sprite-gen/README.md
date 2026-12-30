# sprite-gen — textures and names from a local Factorio install

The script builds a texture atlas and a manifest for `SpriteSkin` from the game installed on this computer. The result goes
to `apps/web/public/game-graphics/`, which is in `.gitignore`: the graphics belong to Wube Software and do not go into the
repository. Without this folder the website shows its own sprites.

## Running

1. A base prototype dump is needed in `tools/catalog-gen/dumps/base-<version>/data-raw-dump.json`
   (see `tools/catalog-gen/README.md` for how to take it).
2. Run the generator:

   ```powershell
   npm run sprites:gen
   ```

   By default the game is looked for in `C:/Games/Steam/steamapps/common/Factorio`. Pass another path with
   `--game <folder>` or the `FACTORIO_PATH` variable. `--dump`, `--catalog` and `--out` are also available.

After updating the game or the catalog, run the generator again and reload the page.

## What goes into the atlas

- For every catalog entity: the first frame of each direction (with shadows), variants of belts (straight, turns, starts and
  ends), pipes and underground belts, the inserter arm, and the game's map colour (`map_color` or the default colour for
  the type). Which prototype properties are read for which type is defined in `src/entities.ts`.
- Icons of items, fluids and recipes (64 px). `icons` layers are composited into one picture.
- Resolution is 64 px per tile (the game's high-resolution sprites without scaling). The browser builds smaller copies for
  small zoom levels while loading.

## Names for the website

`npm run names:gen` writes `names.json` in every folder of `apps/web/src/i18n/locales`: short official names of items, fluids, buildings, recipes and
technologies in English and Ukrainian. The file is committed to the repository; it contains neither descriptions nor the
localisation files themselves. Run it after updating the game or the catalog; pass the game path with `--game` or
`FACTORIO_PATH`.

## Tests

`tests/invariants/sprite-gen.test.ts` checks sprite description parsing, variant selection, packing and names on nodes in
the dump format, so it does not need the game.
