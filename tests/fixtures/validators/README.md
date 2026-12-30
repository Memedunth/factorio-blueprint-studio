# Blueprints for validator tests

`row-composer-packs.json` is the `SpatialBlueprintIR` of the `production-pack-red-compact--packs` workshop from the row
composer: the placement `tools/row-composer/placements/production-pack-red-compact--packs.json`, rebuilt by the same code
as `npm run rows:probe -- show --scenario production-pack-red-compact--packs`. It is a snapshot, so that
`tests/invariants/validator-row-cases.test.ts` does not depend on changes to the composer. On the in-game test stand the
workshop delivered 1.293 of 1.000/s.
