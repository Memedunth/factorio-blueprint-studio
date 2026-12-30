import {
  analyzeSuppliedItems, analyzeSurface, analyzeTechnologyLevels, analyzeUserConstraints, burnerFuelItemId, constraintIssue,
  externalIngredients, SurfaceScope
} from '@fbs/engine';
import type { ConstraintDiagnostic } from '@fbs/engine';
import type { DatasetCatalog } from '@fbs/data';
import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { depositOf } from '../kinds/mining/choices';

/**
 * What to change when a target is not produced on the surface of the request: where it is made and what to bring for
 * that. The engine names the shortest list of raw materials ("bring scrap"), but a player ships finished items: holmium
 * plates for cryogenic science on Aquilo, not scrap and stone. The rules are the same (`SurfaceScope`), and every piece
 * of advice is checked against it.
 */
export interface SurfaceAdvice {
  itemId: string;
  /** Items with which the target is produced on the surface of the request; empty means bringing items will not help. */
  bring: readonly string[];
  /** Surfaces that produce the target without anything brought in. */
  madeOn: readonly string[];
  /** Surfaces where the target is mined, pumped or gathered. */
  foundOn: readonly string[];
  /** The surface with the shortest list of items to bring, when there is no `bring`, `madeOn` or `foundOn`. */
  elsewhere?: { surfaceId: string; bring: readonly string[] };
}

const maxSets = 12;
const maxBring = 6;

interface Scopes {
  /** Surfaces with nothing brought in. */
  plain: ReadonlyMap<string, SurfaceScope>;
  /** Surfaces with every solid item brought in: what is missing even here no shipping will provide (another planet's fluids). */
  stocked: ReadonlyMap<string, SurfaceScope>;
}
const scopeCache = new WeakMap<DatasetCatalog, Scopes>();

function scopesOf(catalog: DatasetCatalog): Scopes {
  let scopes = scopeCache.get(catalog);
  if (!scopes) {
    const solids = new Set(catalog.dataset.items.map(({ id }) => id).filter((id) => catalog.getStackSize(id) !== undefined));
    const all = (supplied?: ReadonlySet<string>) => new Map(catalog.listSurfaces()
      .map((surface) => [surface.id, new SurfaceScope(catalog, surface, supplied ? { supplied } : {})] as const));
    scopeCache.set(catalog, scopes = { plain: all(), stocked: all(solids) });
  }
  return scopes;
}

/**
 * How convenient it is to ship an item to the surface: 1 - another surface makes it by itself; 2 - it is made elsewhere,
 * but also from shipped items; 3 - a raw material (ore, scrap), shipped only when there is no other way. `undefined`
 * means there is nowhere to ship it from: lithium is made only on Aquilo itself.
 */
function haulCost(catalog: DatasetCatalog, surfaceId: string, itemId: string): number | undefined {
  if (catalog.getStackSize(itemId) === undefined) return undefined;
  const { plain, stocked } = scopesOf(catalog);
  const others = [...plain].filter(([id]) => id !== surfaceId).map(([, scope]) => scope);
  if (others.some((scope) => scope.sources.has(itemId))) return 3;
  if (others.some((scope) => scope.isProducible(itemId))) return 1;
  return catalog.getRecipesProducing(itemId).some((recipe) => others.some((scope) =>
    scope.meets(recipe.surfaceConditions) && scope.placeableMachines(recipe).length > 0
    && externalIngredients(recipe).every(({ itemId: id }) => stocked.get(scope.surface.id)!.isProducible(id)))) ? 2 : undefined;
}

function cheapest(sets: readonly (readonly string[])[], cost: (itemId: string) => number): string[][] {
  const seen = new Set<string>();
  const unique: string[][] = [];
  for (const set of sets) {
    const items = [...new Set(set)];
    const key = [...items].sort().join();
    if (items.length > maxBring || seen.has(key)) continue;
    seen.add(key);
    unique.push(items);
  }
  const total = (set: readonly string[]) => set.reduce((sum, id) => sum + cost(id), 0);
  // The sort is stable: at equal cost the shallower option stays, the finished item rather than its raw material.
  return unique.sort((a, b) => total(a) - total(b)).slice(0, maxSets);
}

/** The shortest list of brought items with which the item is produced on the surface; `undefined` when there is none. */
function bringFor(catalog: DatasetCatalog, surfaceId: string, itemId: string, supplied: ReadonlySet<string>, exclude: ReadonlySet<string>): string[] | undefined {
  const surface = catalog.getSurface(surfaceId);
  if (!surface) return undefined;
  const scope = new SurfaceScope(catalog, surface, { supplied });
  const memo = new Map<string, string[][]>();
  const costs = new Map<string, number | undefined>();
  const cost = (id: string) => {
    if (!costs.has(id)) costs.set(id, haulCost(catalog, surfaceId, id));
    return costs.get(id);
  };
  const setCost = (id: string) => cost(id) ?? Infinity;
  const sets = (id: string, path: ReadonlySet<string>): string[][] => {
    if (scope.isProducible(id)) return [[]];
    const known = memo.get(id);
    if (known) return known;
    if (path.has(id)) return [];
    const inner = new Set(path).add(id);
    const found: string[][] = path.size && !exclude.has(id) && cost(id) !== undefined ? [[id]] : [];
    for (const recipe of catalog.getRecipesProducing(id)) {
      if (!scope.meets(recipe.surfaceConditions) || !scope.placeableMachines(recipe).length) continue;
      // A machine that burns what is not available here (a spawner burns bioflux) needs its fuel shipped too.
      const fuels = scope.placeableMachines(recipe).map((machine) => burnerFuelItemId(machine, catalog));
      const needs = [
        ...externalIngredients(recipe).map(({ itemId: ingredient }) => ingredient),
        ...(fuels.every((fuel) => fuel !== undefined && !scope.isProducible(fuel)) ? [fuels[0]!] : [])
      ];
      let combined: string[][] = [[]];
      for (const need of needs) {
        const options = sets(need, inner);
        combined = cheapest(combined.flatMap((left) => options.map((right) => [...left, ...right])), setCost);
        if (!combined.length) break;
      }
      found.push(...combined);
    }
    const result = cheapest(found, setCost);
    memo.set(id, result);
    return result;
  };
  return sets(itemId, new Set()).find((set) => set.length
    && new SurfaceScope(catalog, surface, { supplied: new Set([...supplied, ...set]) }).isProducible(itemId));
}

/** Advice for the targets that the surface of the request does not produce, in target order; empty means all are produced. */
export function surfaceAdvice(intent: ProductionIntent | undefined, catalog: DatasetCatalog): SurfaceAdvice[] {
  const surfaceId = intent?.options.surfaceId;
  const surface = surfaceId === undefined ? undefined : catalog.getSurface(surfaceId);
  if (!intent || surfaceId === undefined || !surface) return [];
  const targets = [...new Set((intent.targets ?? []).map(({ itemId }) => itemId))];
  const exclude = new Set(targets);
  const supplied = new Set((intent.options.suppliedItems ?? []).map(({ itemId }) => itemId));
  const own = new SurfaceScope(catalog, surface, { supplied });
  const missing = targets.filter((itemId) => !own.isProducible(itemId));
  if (!missing.length) return [];
  const others = [...scopesOf(catalog).plain].filter(([id]) => id !== surfaceId).map(([id, scope]) => ({ id, scope }));
  return missing.map((itemId) => {
    const bring = bringFor(catalog, surfaceId, itemId, supplied, exclude) ?? [];
    // What is brought for an earlier target is available to the next one too.
    for (const id of bring) supplied.add(id);
    const foundOn = others.filter(({ scope }) => scope.sources.has(itemId)).map(({ id }) => id);
    const madeOn = others.filter(({ scope, id }) => !foundOn.includes(id) && scope.isProducible(itemId)).map(({ id }) => id);
    if (bring.length || madeOn.length || foundOn.length) return { itemId, bring, madeOn, foundOn };
    const elsewhere = others.map(({ id }) => ({ surfaceId: id, bring: bringFor(catalog, id, itemId, new Set(), exclude) }))
      .filter((option): option is { surfaceId: string; bring: string[] } => option.bring !== undefined)
      .sort((a, b) => a.bring.length - b.bring.length)[0];
    return { itemId, bring, madeOn, foundOn, ...(elsewhere && { elsewhere }) };
  });
}

/** What to bring so the surface produces all targets: empty if it already does, `undefined` if bringing will not help. */
export function importsFor(intent: ProductionIntent, catalog: DatasetCatalog): string[] | undefined {
  const advice = surfaceAdvice(intent, catalog);
  return advice.every(({ bring }) => bring.length) ? [...new Set(advice.flatMap(({ bring }) => bring))] : undefined;
}

/** One change of the request. */
export interface SurfaceFix {
  /** Bring these items (together with what the request already brings). */
  bring?: readonly string[];
  /** Switch to this surface. */
  surfaceId?: string;
}

/** Changes with which the engine accepts all targets of the request: the buttons under the diagnostics. */
export interface SurfaceFixes extends SurfaceFix {
  /** Changes the surface allows but the request's research or recipes do not: instead of a button, what is missing. */
  locked?: ReadonlyArray<SurfaceFix & { diagnostics: readonly ConstraintDiagnostic[] }>;
}

/**
 * Whether the engine will accept the changed request: the same checks before the calculation, in the same order as in
 * `EngineOrchestrator` (surface, player constraints, technology levels, supplied items). `true` means it will;
 * a list means errors of the player constraints; `false` means a refusal for another reason.
 */
function accepts(intent: ProductionIntent, catalog: DatasetCatalog, { bring = [], surfaceId }: SurfaceFix): true | false | ConstraintDiagnostic[] {
  const suppliedItems = [...intent.options.suppliedItems ?? [], ...bring.map((itemId) => ({ itemId }))];
  const next: ProductionIntent = {
    ...intent, options: { ...intent.options, ...(surfaceId !== undefined && { surfaceId }), ...(suppliedItems.length && { suppliedItems }) }
  };
  const surface = analyzeSurface(next, catalog);
  if (surface?.blocked) return false;
  const constraints = analyzeUserConstraints(next, surface?.catalog ?? catalog);
  if (constraints?.blocked) return constraints.diagnostics.filter((diagnostic) => constraintIssue(diagnostic).severity === 'error');
  const levels = analyzeTechnologyLevels(next, constraints?.catalog ?? surface?.catalog ?? catalog);
  if (levels?.blocked) return false;
  return !analyzeSuppliedItems(next, levels?.catalog ?? constraints?.catalog ?? surface?.catalog ?? catalog)?.errors.length;
}

export function surfaceFixes(intent: ProductionIntent | undefined, advice: readonly SurfaceAdvice[], catalog: DatasetCatalog): SurfaceFixes {
  if (!intent || !advice.length) return {};
  const targets = (intent.targets ?? []).map(({ itemId }) => itemId);
  const supplied = new Set((intent.options.suppliedItems ?? []).map(({ itemId }) => itemId));
  const locked: Array<SurfaceFix & { diagnostics: readonly ConstraintDiagnostic[] }> = [];
  /** The first change the engine accepts; when there is none, the first one closed by research stays as an explanation. */
  const offer = (changes: readonly SurfaceFix[]): SurfaceFix => {
    let explained: (typeof locked)[number] | undefined;
    for (const change of changes) {
      const verdict = accepts(intent, catalog, change);
      if (verdict === true) return change;
      if (verdict) explained ??= { ...change, diagnostics: verdict };
    }
    if (explained) locked.push(explained);
    return {};
  };
  const surfaces = catalog.listSurfaces().filter((entry) => {
    if (entry.id === intent.options.surfaceId) return false;
    const scope = new SurfaceScope(catalog, entry, { supplied });
    return targets.every((itemId) => scope.isProducible(itemId) && !scope.sources.has(itemId));
  });
  const brought = offer(advice.every(({ bring }) => bring.length) ? [{ bring: [...new Set(advice.flatMap(({ bring }) => bring))] }] : []);
  const moved = offer(surfaces.map(({ id }) => ({ surfaceId: id })));
  return { ...brought, ...moved, ...(locked.length && { locked }) };
}

/** Targets that the surface gives without a recipe and that the factory does not make: there is no blueprint for them. */
export interface RawTarget {
  itemId: string;
  surfaceId: string;
  /**
   * Where it comes from: `deposit` - from a resource patch worked by the "Mining" kind; `pump` - by an offshore pump
   * straight from a lake or ocean; `gathered` - collected (wood, fruit, asteroid chunks) or obtained otherwise.
   */
  from: 'deposit' | 'pump' | 'gathered';
}

export function rawTargets(intent: ProductionIntent | undefined, catalog: DatasetCatalog, graph: ProductionGraphIR | null): RawTarget[] {
  const surfaceId = intent?.options.surfaceId;
  const surface = surfaceId === undefined ? undefined : catalog.getSurface(surfaceId);
  if (!intent || surfaceId === undefined || !surface) return [];
  const { sources } = new SurfaceScope(catalog, surface);
  const targets = [...new Set((intent.targets ?? []).map(({ itemId }) => itemId))];
  return targets.filter((itemId) => sources.has(itemId) && !graph?.nodes.some(({ outputs }) => outputs.some((flow) => flow.itemId === itemId)))
    .map((itemId) => ({
      itemId, surfaceId, from: surface.pumpableFluidIds.includes(itemId) ? 'pump' : depositOf(catalog, surfaceId, itemId) ? 'deposit' : 'gathered'
    }));
}

/** A mine or wells that give the target, when it needs no factory or has none on the surface of the request. */
export interface MineOffer {
  itemId: string;
  surfaceId: string;
}

export function mineOffers(raw: readonly RawTarget[], advice: readonly SurfaceAdvice[], catalog: IGameDataCatalog): MineOffer[] {
  return [
    ...raw.filter(({ from }) => from === 'deposit').map(({ itemId, surfaceId }) => ({ itemId, surfaceId })),
    ...advice.flatMap(({ itemId, foundOn }) => foundOn.filter((surfaceId) => depositOf(catalog, surfaceId, itemId))
      .slice(0, 1).map((surfaceId) => ({ itemId, surfaceId })))
  ];
}

/**
 * Items of a captive spawner: a recipe without any ingredient in a machine that lives on fuel alone. The site does not
 * suggest factories with them on its own; by the catalog's criterion these are biter eggs.
 */
export function postponedItems(catalog: DatasetCatalog): ReadonlySet<string> {
  return new Set(catalog.listRecipes().filter((recipe) => {
    const machines = recipe.ingredients.length ? [] : catalog.getMachinesForRecipe(recipe);
    return machines.length > 0 && machines.every(({ burnerPowerKW }) => burnerPowerKW !== undefined);
  }).flatMap(({ results }) => results.map(({ itemId }) => itemId)));
}
