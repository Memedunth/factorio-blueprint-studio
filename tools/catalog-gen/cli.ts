import { readFileSync, writeFileSync } from 'node:fs';
import { buildDataset, excerptDump, formatDataset } from './src/transform.js';

/**
 * Generates the data catalog from a Factorio prototype dump. Usage is described in `tools/catalog-gen/README.md`:
 *   npm run catalog:gen -- --dump <data-raw-dump.json> --label base-2.1.28 --out packages/data/src/generated/vanilla-base.json
 *   npm run catalog:gen -- --dump <data-raw-dump.json> --excerpt tests/fixtures/data-raw-excerpt.json
 */
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  const [flag, value] = [process.argv[i], process.argv[i + 1]];
  if (!flag?.startsWith('--') || value === undefined) throw new Error(`Expected "--flag value", got ${flag} ${value}`);
  args.set(flag.slice(2), value);
}
const need = (name: string) => {
  const value = args.get(name);
  if (!value) throw new Error(`Missing --${name}`);
  return value;
};

/** Fixture prototypes: one representative of each shape the generator reads. */
const excerptPicks = {
  recipe: [
    'iron-gear-wheel', 'electronic-circuit', 'engine-unit', 'processing-unit', 'advanced-oil-processing',
    'uranium-processing', 'kovarex-enrichment-process', 'rocket-part', 'water-barrel', 'parameter-0', 'recipe-unknown'
  ],
  'assembling-machine': ['assembling-machine-1', 'assembling-machine-2', 'chemical-plant', 'oil-refinery'],
  furnace: ['stone-furnace', 'electric-furnace'],
  'rocket-silo': ['rocket-silo'],
  lab: ['lab'],
  beacon: ['beacon'],
  'transport-belt': ['transport-belt'],
  'underground-belt': ['underground-belt'],
  splitter: ['splitter'],
  inserter: ['inserter', 'bulk-inserter'],
  'electric-pole': ['medium-electric-pole', 'substation'],
  pipe: ['pipe'],
  'pipe-to-ground': ['pipe-to-ground'],
  'storage-tank': ['storage-tank'],
  pump: ['pump'],
  generator: ['steam-engine', 'steam-turbine'],
  boiler: ['boiler', 'heat-exchanger'],
  'solar-panel': ['solar-panel'],
  accumulator: ['accumulator'],
  reactor: ['nuclear-reactor'],
  container: ['factorio-logo-11tiles', 'steel-chest'],
  'mining-drill': ['electric-mining-drill', 'burner-mining-drill', 'pumpjack'],
  'offshore-pump': ['offshore-pump'],
  'heat-pipe': ['heat-pipe'],
  roboport: ['roboport'],
  'logistic-container': ['requester-chest', 'storage-chest'],
  'logistic-robot': ['logistic-robot'],
  'construction-robot': ['construction-robot'],
  resource: ['iron-ore', 'uranium-ore', 'crude-oil'],
  'rail-planner': ['rail'],
  'straight-rail': ['straight-rail'],
  'half-diagonal-rail': ['half-diagonal-rail'],
  'curved-rail-a': ['curved-rail-a'],
  'curved-rail-b': ['curved-rail-b'],
  'legacy-straight-rail': ['legacy-straight-rail'],
  'train-stop': ['train-stop'],
  'rail-signal': ['rail-signal'],
  locomotive: ['locomotive'],
  'cargo-wagon': ['cargo-wagon'],
  'fluid-wagon': ['fluid-wagon'],
  'item-with-entity-data': ['locomotive', 'cargo-wagon', 'fluid-wagon'],
  item: [
    'coal', 'iron-plate', 'assembling-machine-1', 'assembling-machine-2', 'chemical-plant', 'oil-refinery',
    'stone-furnace', 'electric-furnace', 'rocket-silo', 'lab', 'beacon', 'transport-belt', 'underground-belt',
    'splitter', 'inserter', 'bulk-inserter', 'medium-electric-pole', 'substation', 'pipe', 'pipe-to-ground',
    'storage-tank', 'pump', 'nuclear-fuel', 'steam-engine', 'steam-turbine', 'boiler', 'heat-exchanger',
    'solar-panel', 'accumulator', 'nuclear-reactor', 'steel-chest', 'electric-mining-drill', 'burner-mining-drill',
    'pumpjack', 'offshore-pump', 'heat-pipe', 'roboport', 'requester-chest', 'storage-chest', 'logistic-robot',
    'construction-robot', 'train-stop', 'rail-signal'
  ],
  module: ['speed-module-3', 'productivity-module-3'],
  fluid: ['water', 'crude-oil', 'steam', 'parameter-0'],
  technology: [
    'advanced-circuit', 'plastics', 'steam-power', 'physical-projectile-damage-7', 'mining-productivity-1', 'research-speed-1',
    'inserter-capacity-bonus-2', 'worker-robots-storage-1'
  ],
  planet: ['nauvis'],
  'surface-property': ['solar-power', 'day-night-cycle'],
  tile: ['water', 'grass-1'],
  'utility-constants': ['default']
} as const;

const dump: unknown = JSON.parse(readFileSync(need('dump'), 'utf8'));
const excerpt = args.get('excerpt');
if (excerpt) {
  const cut = excerptDump(dump, excerptPicks);
  // The game constants take hundreds of kilobytes, and the generator reads one field from them.
  const constants = cut['utility-constants'] as { default: Record<string, unknown> };
  constants.default = { default_pipeline_extent: constants.default.default_pipeline_extent };
  // From a planet the generator reads surface properties, heating and the IDs of entities and tiles of
  // `autoplace_settings`; the other map generation settings take tens of kilobytes.
  const planets = cut.planet as Record<string, Record<string, unknown>>;
  for (const [name, planet] of Object.entries(planets)) {
    const autoplace = ((planet.map_gen_settings ?? {}) as { autoplace_settings?: Record<string, { settings?: object }> })
      .autoplace_settings ?? {};
    const names = (kind: string) => ({ settings: Object.fromEntries(Object.keys(autoplace[kind]?.settings ?? {}).map((key) => [key, {}])) });
    planets[name] = {
      type: planet.type, name: planet.name, surface_properties: planet.surface_properties,
      ...(planet.entities_require_heating !== undefined && { entities_require_heating: planet.entities_require_heating }),
      map_gen_settings: { autoplace_settings: { entity: names('entity'), tile: names('tile') } }
    };
  }
  writeFileSync(excerpt, `${JSON.stringify(cut, null, 1)}\n`);
  console.log(`Wrote ${excerpt}`);
} else {
  const dataset = buildDataset(dump, need('label'));
  writeFileSync(need('out'), formatDataset(dataset));
  console.log(`Wrote ${need('out')}: ${dataset.recipes.length} recipes, ${dataset.entities.length} entities, `
    + `${dataset.items.length} items, ${dataset.fluids.length} fluids`);
}
