import { modulePresetRequirements } from '@fbs/engine';
import type { BeaconDensity, BeltTier, ModulePreset, ProductionIntent } from '@fbs/ir';
import { baseGameData, defaultSurfaceId, loadGameData } from '../catalog/gameData';
import type { GameData, GameDataId } from '../catalog/gameData';
import { machineGroupsFor } from '../catalog/surfaceMachines';
import { buildIntent, defaultOptions, formFromIntent, newRow } from '../form/factoryForm';
import type { FactoryOptions, SiteMode, TargetRow } from '../form/factoryForm';
import { normalizeIntent } from './factoryLink';
import { idToN, inflateZip } from './factorioLab/compression';
import { factorioLabMods } from './factorioLab/factorioLabData';
import { splitQuality, unpackHashList } from './factorioLab/hashList';
import type { FactorioLabMod, FactorioLabPreset } from './factorioLab/types';

/**
 * Import of a FactorioLab link (https://factoriolab.github.io) as the input of the form.
 *
 * The format was worked out from FactorioLab's open source code (MIT): `src/state/router/router-sync.ts`, `zip.ts`,
 * `migration.ts`, `lab-params.ts`. A link is `/<dataset>/list?<parameters>`; the parameters are either bare
 * (`o=iron-plate*30&v=12`) or compressed (`z=<deflate in FactorioLab base64>&v=12`), and then the IDs of items, machines,
 * belts and modules are replaced by indices into the dataset's hash lists (`factorioLabData.ts`). Fields of a record are
 * separated by `*`, list elements by `~`, an empty list is `_`. Schema versions 11 and 12 are read: FactorioLab itself
 * converts older ones to 12 when the link is opened in it.
 *
 * What has a counterpart in the form is carried over: "output" targets in items or belts, the belt tier, machines of the
 * catalog groups, modules and beacons (as a preset). Everything else goes into `dropped` so the UI can say so.
 *
 * The dataset of the link determines the game data: datasets with Space Age planets (`2x1`, `spa`) open as Space Age on
 * Nauvis, the rest (`2.0`, `2.1`, `2q1`) as the base game. FactorioLab planets (`loc`) are not carried over to the
 * surface: the FactorioLab format snapshot (`factorioLabData.ts`) has no hash list or encoding of locations.
 */

/** What was not carried over from the link into the form. `detail` is the ID, amount or parameter name, as is. */
export type FactorioLabDropCode =
  | 'quality' | 'unknown-item' | 'objective-type' | 'objective-unit' | 'objective-value'
  | 'objective-settings' | 'belt' | 'machines' | 'modules' | 'module-tier' | 'beacon-count'
  | 'item-settings' | 'recipe-settings' | 'machine-settings' | 'excluded-items' | 'excluded-recipes'
  | 'technologies' | 'fuel' | 'wagons' | 'logistics' | 'recipe-cost' | 'net-production' | 'maximize'
  | 'overclock' | 'beacon-receivers' | 'proliferator' | 'bonuses' | 'locations' | 'costs' | 'unknown-parameter';

export interface FactorioLabDropped {
  code: FactorioLabDropCode;
  detail?: string;
}

export type FactorioLabError = 'empty' | 'unsupported-version' | 'unsupported-dataset' | 'malformed' | 'no-targets' | 'game-data';

export type FactorioLabImport =
  | {
    kind: 'ok';
    /** FactorioLab dataset (`2x1`, `2.0`…). */
    dataset: string;
    /** Game data the link is opened with. */
    game: GameDataId;
    /** Space Age surface; the base game has no such field. */
    surfaceId?: string;
    /** The request in the canonical form of our own link. */
    intent: ProductionIntent;
    /** Form state from this request, as our own link would open it. */
    form: { rows: TargetRow[]; options: FactoryOptions; mode: SiteMode };
    dropped: FactorioLabDropped[];
  }
  | { kind: 'error'; reason: FactorioLabError; detail?: string; dropped: FactorioLabDropped[] };

type Params = Record<string, string[]>;

const readableVersions = ['11', '12'];
/** The default FactorioLab dataset (`DEFAULT_MOD`), when the path has none. */
const defaultDataset = '2x1';
/** FactorioLab pages that may stand in the path in place of a dataset. */
const pageSegments = new Set(['list', 'flow', 'data', 'wizard']);
const fieldSep = '*';
const arraySep = '~';
const empty = '_';

/** FactorioLab objective units and types (`ObjectiveUnit`, `ObjectiveType`). */
const unitItems = 0;
const unitBelts = 1;
const unitMachines = 3;
const typeOutput = 0;
/** Seconds in a display unit (`DisplayRate`: 0 per second, 1 per minute, 2 per hour); minute by default. */
const displayRateSeconds: Readonly<Record<string, number>> = { 0: 1, 1: 60, 2: 3600 };
const defaultDisplayRate = '1';

/**
 * Parameters that only affect how FactorioLab looks, are already read, or that FactorioLab itself no longer reads
 * (`bic`, `mit` from old version 11 links).
 */
const consumedParams = new Set([
  'v', 'z', 'o', 'i', 'r', 'm', 'e', 'b', 'odr', 'mpr', 'ibe', 'ipi', 'mmr', 'mer', 'mbe',
  'och', 'ich', 'rch', 'v10ich', 'v10rch', 'tfi', 'tso', 'tas', 'tpg', 'tro', 'bic', 'mit'
]);
/** Parameters with no counterpart in the form. */
const droppedParams: Readonly<Record<string, FactorioLabDropCode>> = {
  iex: 'excluded-items', v10iex: 'excluded-items', rex: 'excluded-recipes', v10rex: 'excluded-recipes',
  tre: 'technologies', v10tre: 'technologies', mfr: 'fuel', icw: 'wagons', ifw: 'wagons',
  ifr: 'logistics', ist: 'logistics', rcm: 'recipe-cost', rnp: 'net-production', omt: 'maximize', orm: 'maximize',
  moc: 'overclock', mbr: 'beacon-receivers', mps: 'proliferator', bmi: 'bonuses',
  bre: 'bonuses', brp: 'bonuses', loc: 'locations', cfa: 'costs', cma: 'costs', cfp: 'costs', cun: 'costs',
  cex: 'costs', csu: 'costs', cmx: 'costs', cre: 'costs'
};

/** Beacon densities the form has (`BeaconDensity` without `auto`). */
const beaconDensities = [1, 4, 8] as const satisfies readonly BeaconDensity[];

/** FactorioLab counterparts in the game data: belt tiers, entity types, items, module presets. */
interface GameMapping {
  beltTiers: readonly BeltTier[];
  beltTierById: ReadonlyMap<string, BeltTier>;
  entityTypes: ReadonlyMap<string, string>;
  producible: ReadonlySet<string>;
  prodOnly: ReturnType<typeof modulePresetRequirements>;
  beaconed: ReturnType<typeof modulePresetRequirements>;
}

const mappings = new WeakMap<GameData, GameMapping>();
function mappingOf(game: GameData): GameMapping {
  let mapping = mappings.get(game);
  if (!mapping) {
    const { catalog } = game;
    mapping = {
      beltTiers: game.beltTiers,
      beltTierById: new Map(game.beltTiers.map((tier) => [catalog.getBeltEntityId(tier), tier])),
      entityTypes: new Map(catalog.dataset.entities.map(({ id, type }) => [id, type])),
      producible: new Set(game.items.map(({ id }) => id)),
      prodOnly: modulePresetRequirements(catalog, 'prod-only'),
      beaconed: modulePresetRequirements(catalog, 'beaconed-t3')
    };
    mappings.set(game, mapping);
  }
  return mapping;
}

/** The data set of a link; a name that every object has is not one. */
const modOf = (datasetId: string): FactorioLabMod | undefined => (Object.hasOwn(factorioLabMods, datasetId) ? factorioLabMods[datasetId] : undefined);

/** Game data a FactorioLab dataset opens with: datasets with Space Age planets use Space Age, the rest the base game. */
export function gameDataIdOfDataset(datasetId: string): GameDataId | undefined {
  const mod = modOf(datasetId);
  return mod ? (mod.spaceAge ? 'space-age' : 'base') : undefined;
}

/** Link → parameters: a full URL, a path with a query, or just the query. */
function splitLink(link: string): { dataset?: string; query: string } {
  const text = link.trim().replace(/#.*$/, '');
  const question = text.indexOf('?');
  const path = question >= 0 ? text.slice(0, question) : text.includes('=') ? '' : text;
  const query = question >= 0 ? text.slice(question + 1) : text.includes('=') ? text : '';
  const segments = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').split('/').filter(Boolean);
  const dataset = segments.find((segment) => !pageSegments.has(segment));
  return { ...(dataset !== undefined && { dataset }), query };
}

/** `a=1&o=x&o=y` → { a: ['1'], o: ['x', 'y'] }; a value is split at the first `=`. */
function toParams(query: string, decode: boolean): Params | undefined {
  const params = Object.create(null) as Params;
  for (const section of query.split('&')) {
    if (!section) continue;
    const at = section.indexOf('=');
    const key = at >= 0 ? section.slice(0, at) : section;
    let value = at >= 0 ? section.slice(at + 1) : '';
    if (decode) {
      try {
        value = decodeURIComponent(value);
      } catch {
        return undefined;
      }
    }
    (params[key] ??= []).push(value);
  }
  return params;
}

/**
 * Parses a FactorioLab link. No network and no state; asynchronous because of inflating `z` and the Space Age data, which
 * `loadGame` loads only for a Space Age dataset with a readable schema version.
 */
export async function importFactorioLabLink(
  link: string, loadGame: (id: GameDataId) => Promise<GameData> = loadGameData
): Promise<FactorioLabImport> {
  const { dataset, query } = splitLink(link);
  const outer = toParams(query, false);
  if (!outer || !Object.keys(outer).length) return { kind: 'error', reason: 'empty', dropped: [] };
  const zip = outer.z?.[0];
  let params: Params | undefined;
  if (zip !== undefined) {
    const inflated = await inflateZip(zip);
    params = inflated === undefined ? undefined : toParams(inflated, false);
    if (params) params.v = outer.v ?? params.v ?? [];
  } else {
    params = toParams(query, true);
  }
  if (!params) return { kind: 'error', reason: 'malformed', dropped: [] };
  const datasetId = dataset ?? defaultDataset;
  const version = params.v?.[0];
  let game = baseGameData;
  if (gameDataIdOfDataset(datasetId) === 'space-age' && version !== undefined && readableVersions.includes(version)) {
    try {
      game = await loadGame('space-age');
    } catch (error) {
      return { kind: 'error', reason: 'game-data', detail: error instanceof Error ? error.message : String(error), dropped: [] };
    }
  }
  return parseFactorioLabParams(datasetId, params, zip !== undefined, game);
}

interface Lists {
  items: Array<string | null>;
  belts: Array<string | null>;
  machines: Array<string | null>;
  modules: Array<string | null>;
  beacons: Array<string | null>;
}

const listCache = new Map<string, Lists>();
function hashLists(datasetId: string, mod: FactorioLabMod): Lists {
  let lists = listCache.get(datasetId);
  if (!lists) {
    lists = {
      items: unpackHashList(mod.hash.items), belts: unpackHashList(mod.hash.belts),
      machines: unpackHashList(mod.hash.machines), modules: unpackHashList(mod.hash.modules),
      beacons: unpackHashList(mod.hash.beacons)
    };
    listCache.set(datasetId, lists);
  }
  return lists;
}

/**
 * Parses already unpacked parameters (versions 11–12). `hashed` - IDs are written as hash list indices. `game` - the game
 * data of the dataset (`gameDataIdOfDataset`); a Space Age dataset is not parsed without Space Age data.
 */
export function parseFactorioLabParams(
  datasetId: string, raw: Readonly<Params>, hashed: boolean, game: GameData = baseGameData
): FactorioLabImport {
  const dropped: FactorioLabDropped[] = [];
  const drop = (code: FactorioLabDropCode, detail?: string) => {
    if (!dropped.some((entry) => entry.code === code && entry.detail === detail)) {
      dropped.push({ code, ...(detail !== undefined && { detail }) });
    }
  };
  const version = raw.v?.[0];
  if (version === undefined || !readableVersions.includes(version)) {
    return { kind: 'error', reason: 'unsupported-version', detail: version ?? '0', dropped };
  }
  const mod = modOf(datasetId);
  if (!mod) return { kind: 'error', reason: 'unsupported-dataset', detail: datasetId, dropped };
  if (gameDataIdOfDataset(datasetId) !== game.id) return { kind: 'error', reason: 'game-data', detail: datasetId, dropped };
  const { catalog } = game;
  const { beltTiers, beltTierById, entityTypes, producible, prodOnly, beaconed } = mappingOf(game);
  const lists = hashLists(datasetId, mod);
  const one = (key: string) => raw[key]?.[0];
  const many = (key: string) => raw[key] ?? [];

  /** One ID: in a compressed link, an index into the list. `undefined` - the field is empty, `null` - unknown index. */
  const id = (value: string | undefined, list: Array<string | null>): string | null | undefined => {
    if (!value) return undefined;
    if (value === empty) return undefined;
    return hashed ? list[idToN(value)] ?? null : value;
  };
  const ids = (value: string | undefined, list: Array<string | null>): string[] | undefined => {
    if (!value) return undefined;
    if (value === empty) return [];
    return value.split(arraySep).map((entry) => id(entry, list)).filter((entry): entry is string => !!entry);
  };
  /** The normal variant of the ID; the quality is reported as lost. */
  const base = (value: string) => {
    const { baseId, quality } = splitQuality(value);
    if (quality) drop('quality', value);
    return baseId;
  };

  for (const key of Object.keys(raw)) {
    if (consumedParams.has(key)) continue;
    const code = droppedParams[key];
    drop(code ?? 'unknown-parameter', code ? undefined : key);
  }

  // The preset and the dataset's default values (`SettingsStore.computeDefaults`).
  const presetId = Number(one('mpr') ?? 0);
  const preset: FactorioLabPreset = mod.defaults.presets.find(({ id: candidate }) => candidate === presetId)
    ?? mod.defaults.presets[0] ?? { id: 0 };
  const fallback = <K extends keyof FactorioLabPreset>(key: K) => preset[key] ?? mod.defaults[key as keyof FactorioLabMod['defaults']] as FactorioLabPreset[K];

  // Belt: the first in the ranking that the catalog has; an unknown one (turbo outside Space Age) gives the fastest available.
  const beltRank = [
    ...ids(one('ibe'), lists.belts) ?? fallback('beltRank') ?? []
  ];
  let beltTier: BeltTier = defaultOptions.beltTier;
  for (const entry of beltRank) {
    const beltId = base(entry);
    const tier = beltTierById.get(beltId);
    if (tier) {
      beltTier = tier;
      break;
    }
    const type = entityTypes.get(beltId);
    if (type !== undefined && type !== 'transport-belt') continue;
    drop('belt', beltId);
    beltTier = beltTiers[beltTiers.length - 1] ?? beltTier;
    break;
  }

  // Machines: in each group the first in the ranking, otherwise the first in FactorioLab dataset order (`Options.bestMatch`).
  const machineRank = (ids(one('mmr'), lists.machines) ?? [...fallback('machineRank') ?? []]).map(base);
  for (const machineId of machineRank) if (!entityTypes.has(machineId)) drop('machines', machineId);
  const labOrder = lists.machines.filter((entry): entry is string => !!entry && !splitQuality(entry).quality);
  // Space Age: surface groups; a machine without a rank stays the default for the surface (profile order).
  const machines = game.id === 'space-age'
    ? Object.fromEntries(machineGroupsFor(game, defaultSurfaceId).flatMap(({ role, machines: group }) => {
      const ranked = machineRank.find((machineId) => group.includes(machineId));
      return ranked === undefined ? [] : [[role, ranked]];
    }))
    : Object.fromEntries(game.machineGroups.map(({ role, machines: group, defaultId }) =>
      [role, machineRank.find((machineId) => group.includes(machineId)) ?? labOrder.find((machineId) => group.includes(machineId)) ?? defaultId]));

  // Modules and beacons: the first ranked module in machines, and the common beacons (`mbe` → `b` → `e`).
  const moduleSettings = many('e').map((entry) => {
    const [count, moduleId] = entry.split(fieldSep);
    return { count, moduleId: id(moduleId, lists.modules) };
  });
  const beaconSettings = many('b').map((entry) => {
    const [count, modules, beaconId] = entry.split(fieldSep);
    return {
      count: Number(count ?? 0) || 0,
      modules: modules && modules !== empty ? modules.split(arraySep).map((index) => moduleSettings[Number(index)]) : [],
      beaconId: id(beaconId, lists.beacons)
    };
  });
  const presetBeacon = fallback('beacon');
  const beacons = one('mbe') !== undefined
    ? (one('mbe') === empty ? [] : one('mbe')!.split(arraySep).map((index) => beaconSettings[Number(index)]))
    : presetBeacon
      ? [{ count: Number(preset.beaconCount ?? 0), modules: [{ count: undefined, moduleId: fallback('beaconModule') }], beaconId: presetBeacon }]
      : [];
  const activeBeacons = beacons.filter((beacon) => beacon && beacon.count > 0);
  const beaconCount = activeBeacons.reduce((sum, beacon) => sum + beacon!.count, 0);
  const beaconModules = activeBeacons.flatMap((beacon) => beacon!.modules.map((module) => module?.moduleId ?? fallback('beaconModule')));
  const beaconIds = activeBeacons.map((beacon) => beacon!.beaconId ?? presetBeacon);
  const moduleRank = (ids(one('mer'), lists.modules) ?? [...fallback('moduleRank') ?? []]).map(base);
  beaconModules.forEach((moduleId) => moduleId && base(moduleId));
  beaconIds.forEach((beaconId) => beaconId && base(beaconId));
  const firstModule = moduleRank[0];
  const isProductivity = (moduleId: string | undefined) => !!moduleId && (catalog.getModuleEffects?.(moduleId)?.productivity ?? 0) > 0;

  let modulePreset: ModulePreset = 'none';
  let beaconDensity: BeaconDensity = defaultOptions.beaconDensity;
  if (beaconCount > 0) {
    const matches = firstModule === beaconed.moduleItems[0]
      && beaconModules.every((moduleId) => moduleId !== undefined && splitQuality(moduleId).baseId === beaconed.moduleItems[1])
      && beaconIds.every((beaconId) => beaconId !== undefined && splitQuality(beaconId).baseId === beaconed.beaconEntityId);
    if (matches) {
      modulePreset = 'beaconed-t3';
      const density = beaconDensities.find((candidate) => candidate === beaconCount);
      if (density === undefined) drop('beacon-count', String(beaconCount));
      beaconDensity = density ?? 'auto';
    } else {
      drop('modules', [firstModule ?? '-', ...new Set(beaconModules.filter(Boolean))].join(' + '));
    }
  } else if (firstModule !== undefined) {
    if (isProductivity(firstModule)) {
      modulePreset = 'prod-only';
      if (firstModule !== prodOnly.moduleItems[0]) drop('module-tier', firstModule);
    } else {
      drop('modules', firstModule);
    }
  }

  // Settings of individual items, recipes and machines.
  const itemSettings = many('i').map((entry) => entry.split(fieldSep));
  if (itemSettings.length) drop('item-settings', itemSettings.map(([itemId]) => id(itemId, lists.items) ?? '?').join(', '));
  if (many('r').length) drop('recipe-settings', hashed ? String(many('r').length) : many('r').map((entry) => entry.split(fieldSep)[0]).join(', '));
  if (many('m').length) drop('machine-settings', many('m').map((entry) => id(entry.split(fieldSep)[0], lists.machines) ?? '?').join(', '));

  // Targets.
  const secondsPerUnit = displayRateSeconds[one('odr') ?? defaultDisplayRate] ?? 60;
  const rates = new Map<string, number>();
  for (const objective of many('o')) {
    const [target, valueText, unitText, typeText, ...settings] = objective.split(fieldSep);
    const unit = unitText ? Number(unitText) : unitItems;
    const type = typeText ? Number(typeText) : typeOutput;
    if (unit === unitMachines) {
      drop('objective-unit', hashed ? 'recipe' : target);
      continue;
    }
    const rawId = id(target, lists.items);
    if (!rawId) {
      drop('unknown-item', target ?? '');
      continue;
    }
    const itemId = base(rawId);
    if (type !== typeOutput) {
      drop('objective-type', itemId);
      continue;
    }
    if (settings.some(Boolean)) drop('objective-settings', itemId);
    if (!producible.has(itemId)) {
      drop('unknown-item', itemId);
      continue;
    }
    const value = parseRational(valueText);
    if (value === undefined || value <= 0) {
      drop('objective-value', `${itemId}: ${valueText}`);
      continue;
    }
    let perSecond: number;
    if (unit === unitItems) {
      perSecond = value / secondsPerUnit;
    } else if (unit === unitBelts && !game.isFluidItem(itemId)) {
      perSecond = value * catalog.getBeltThroughput(beltTier);
    } else {
      drop('objective-unit', itemId);
      continue;
    }
    rates.set(itemId, (rates.get(itemId) ?? 0) + perSecond);
  }
  if (!rates.size) return { kind: 'error', reason: 'no-targets', dropped };

  const options: FactoryOptions = {
    ...defaultOptions, beltTier, machines, modulePreset, beaconDensity
  };
  const rows = [...rates].map(([itemId, perSecond]) => newRow(itemId, String(perSecond)));
  // The rate string is the full number: the request is exact, and `formFromIntent` rounds it for the form.
  // Space Age on Nauvis, like the form's default choice; for the base game the request carries no surface.
  const spaceAge = game.id === 'space-age';
  const intent = normalizeIntent(buildIntent(rows, options, 'advanced', spaceAge ? { game, surfaceId: defaultSurfaceId } : undefined));
  return {
    kind: 'ok', dataset: datasetId, game: game.id, ...(spaceAge && { surfaceId: defaultSurfaceId }),
    intent, form: formFromIntent(intent, game), dropped
  };
}

/** A FactorioLab number: decimal, `p/q` or `n p/q`. Formulas (`=…`) are not read. */
function parseRational(text: string | undefined): number | undefined {
  if (!text) return 1;
  if (text.startsWith('=')) return undefined;
  const [whole, fraction] = text.includes('/') ? text.split('/', 2) as [string, string] : [text, undefined];
  if (fraction === undefined) return finite(Number(whole));
  const parts = whole.trim().split(/\s+/);
  const numerator = Number(parts[parts.length - 1]);
  const integer = parts.length > 1 ? Number(parts[0]) : 0;
  return finite(integer + numerator / Number(fraction));
}

function finite(value: number): number | undefined {
  return Number.isFinite(value) ? value : undefined;
}
