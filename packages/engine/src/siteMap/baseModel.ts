import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, RecipePrototype, SpatialBlueprintIR } from '@fbs/ir';
import { entityPrototype } from '../entityQuality.js';
import { ejectionTile, ejectsProducts } from '../grid/ejection.js';
import { EntityRole, isLab, isPipe, isPump, isRocketSilo, isStorageTank, isUndergroundPipe } from '../grid/entityRoles.js';
import { directionStep, getActiveFluidPorts, getRotatedFluidBox, oppositeDirection } from '../grid/fluidGeometry.js';
import { beltTransferRate, inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { buildLaneNetwork, laneFromSide } from '../grid/laneNetwork.js';
import type { LaneIndex, LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { productiveAmount, recipeProductivity, spatialMachineEffects } from '../productionEffects.js';
import type { SiteBlueprintDTO, SiteEntityDTO } from './siteBlueprint.js';
import { siteCell } from './siteLayout.js';
import type { SiteLayout } from './siteLayout.js';

/** What a player says about an input that the blueprint does not explain. */
export interface BaseAnswer {
  /** One item for the whole input, or two: the right and the left lane of a belt. */
  readonly items: readonly string[];
  /** Items per second in all; without it the input is taken for full. */
  readonly ratePerSecond?: number;
}

/** An input of a generated block as its plan has it: the building it enters and what it brings. */
export interface PlannedInput { readonly entityId: number; readonly itemId: string; readonly ratePerSecond: number }

/** What a blueprint does not show about its drills. */
export interface BaseMining {
  /** Mean yield of its wells as a share of the normal one. */
  readonly wellYield?: number;
  /** Mining productivity of the research: 0.2 for 20 %. */
  readonly productivityBonus?: number;
}

export interface BaseReadingInput {
  /** The blueprint of the base as it lies on the map, and its layout. */
  readonly blueprint: SiteBlueprintDTO;
  readonly layout: SiteLayout;
  readonly catalog: IGameDataCatalog;
  /** Every recipe of the game: furnaces of a blueprint do not name theirs. */
  readonly recipes: readonly RecipePrototype[];
  /** Tiles of each resource under a drill, by the number of the drill in the blueprint (from 1). */
  readonly ores?: Readonly<Record<number, Readonly<Record<string, number>>>>;
  /** What is known of the mining of this blueprint; otherwise its wells give 100 % and nothing is researched. */
  readonly mining?: BaseMining;
  /** Answers of the player by the key of the input (`BaseSource.id`). */
  readonly answers?: Readonly<Record<string, BaseAnswer>>;
  /** Inputs of a block this site generated; what the player says goes first. */
  readonly planned?: readonly PlannedInput[];
  /** The player empties the chests nobody here empties: a mall is then read by what it makes, not as full and idle. */
  readonly areChestsEmptied?: boolean;
}

/**
 * Everything that holds materials has a number. The lanes of belts come first: `2 × node + lane`; then the insides of
 * machines, chests, trains and pipes.
 */
export type Holder = number;

/** The tiles each drill digs, from the corner of the layout: the map tells what lies there. */
export function drillAreas(layout: SiteLayout, catalog: IGameDataCatalog): Array<{ id: number; x: number; y: number; width: number; height: number }> {
  return layout.spatial.entities.flatMap((entity) => {
    if (layout.unknown.has(entity.prototypeId)) return [];
    let proto: EntityPrototype;
    try {
      proto = catalog.getEntity(entity.prototypeId);
    } catch {
      return [];
    }
    if (!proto.mining) return [];
    const { width, height } = getEntityFootprint(proto, entity.dir);
    // A well gives to the pump that stands on it; ore is dug around the drill too.
    const side = proto.mining.dropTile ? proto.mining.areaSize : Math.max(width, height);
    return [{ id: entity.id, x: entity.tx + Math.floor((width - side) / 2), y: entity.ty + Math.floor((height - side) / 2), width: side, height: side }];
  });
}

export interface BaseFlow { readonly holder: Holder; readonly itemId: string; readonly ratePerSecond: number }

/** What a machine does at full speed. */
export interface BaseProcess {
  readonly recipeId?: string;
  readonly takes: readonly BaseFlow[];
  readonly gives: readonly BaseFlow[];
}

export interface BaseMachine {
  readonly entity: PlacedEntity;
  readonly input: Holder;
  readonly output: Holder;
  /** Known processes; those of an open machine come from what reaches it. */
  processes: BaseProcess[];
  /** One that names no recipe: `by-input` (a furnace) makes what is put in, `by-packs` (a laboratory) uses the packs it gets. */
  readonly open?: {
    readonly kind: 'by-input' | 'by-packs';
    readonly recipes: readonly RecipePrototype[];
    /** What to expect in it when nothing around gives a hint. */
    readonly expects: readonly string[];
    process(recipe: RecipePrototype): BaseProcess;
  };
  /** Joules it burns, when it burns something. */
  readonly fuel?: { readonly itemIds: readonly string[]; readonly usual: string; perSecond(itemId: string): number };
  /** Turned off when the machine lacks a recipe or the game data lack the recipe. */
  readonly problem?: 'no-recipe' | 'unknown-recipe';
}

/** An arm, a drill's chute or the robots: moves items from one holder to another. */
export interface BaseLink {
  readonly from: readonly Holder[];
  readonly to: Holder;
  readonly ratePerSecond: number;
  /** Items it moves; without it, whatever the target takes. */
  readonly only?: ReadonlySet<string>;
  readonly except?: ReadonlySet<string>;
  /** Number of the arm in the blueprint. */
  readonly armId?: number;
}

/** A place where materials come from outside the blueprint. */
export interface OutsideSource {
  /** Kind and number of the building in the blueprint: the same after the base is moved or turned. */
  readonly id: string;
  readonly kind: 'belt' | 'chest' | 'train' | 'drills' | 'robots' | 'fluid';
  readonly tx: number;
  readonly ty: number;
  readonly holders: readonly Holder[];
  /** Items named by the blueprint or the map. */
  readonly named?: readonly string[];
  /** Items it can carry at all; without it, any. */
  readonly possible?: ReadonlySet<string>;
  /** What drills dig of each ore: scrap comes faster than iron, uranium slower. */
  readonly rates?: ReadonlyMap<string, number>;
}

export interface BaseStation {
  readonly entity: PlacedEntity;
  readonly name: string;
  /** Cargo that arms take from trains and put into them. */
  readonly unload: Holder;
  readonly load: Holder;
}

export interface BaseStore {
  readonly entity: PlacedEntity;
  readonly holder: Holder;
  /** Robots bring what it asks for. */
  readonly isRequester: boolean;
}
export interface BasePipes { readonly holder: Holder; readonly itemId?: string; readonly entities: readonly PlacedEntity[] }

export interface BaseModel {
  readonly spatial: SpatialBlueprintIR;
  readonly network: ReturnType<typeof buildLaneNetwork>;
  readonly holders: number;
  readonly machines: readonly BaseMachine[];
  readonly links: readonly BaseLink[];
  readonly sources: readonly OutsideSource[];
  readonly stations: readonly BaseStation[];
  readonly stores: readonly BaseStore[];
  readonly pipes: readonly BasePipes[];
  /** Holders from which everything leaves: trains being loaded, steam. */
  readonly drains: ReadonlySet<Holder>;
  /** Pipes with the steam of boilers and heat exchangers. */
  readonly steam: ReadonlySet<Holder>;
  /** Trains at no stop. */
  readonly nameless?: Holder;
  /** What a holder takes; holders without an entry take anything. */
  readonly accepts: ReadonlyMap<Holder, ReadonlySet<string>>;
  /** The entity on a tile of the layout. */
  entityAt(tx: number, ty: number): PlacedEntity | undefined;
}

export const laneHolder = (node: LaneNode, lane: LaneIndex): Holder => 2 * node.index + lane;

/** Track behind a stop along which the wagons of its train stand. */
const TRAIN_TILES = 200;
/** A machine that takes more kinds of items than this is a recycler; asking which of hundreds comes in makes sense only for ore. */
const MANY_ITEMS = 24;
/** Items per second of an arm the catalog has no rate for (the burner inserter). */
const SLOW_ARM = 0.6;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;

export function armFilter(dto: SiteEntityDTO): Pick<BaseLink, 'only' | 'except'> {
  if (dto.use_filters !== true || !Array.isArray(dto.filters)) return {};
  const names = new Set(dto.filters.flatMap((entry) => isRecord(entry) && text(entry.name) ? [entry.name as string] : []));
  if (!names.size) return {};
  return dto.filter_mode === 'blacklist' ? { except: names } : { only: names };
}

/** Items a combinator or a display panel shows: players put one at the start of a belt to name it. */
function signsOf(dto: SiteEntityDTO): string[] {
  const icon = isRecord(dto.icon) ? [dto.icon] : [];
  const control = isRecord(dto.control_behavior) && isRecord(dto.control_behavior.sections) ? dto.control_behavior.sections.sections : undefined;
  const filters = Array.isArray(control) ? control.flatMap((section) => (isRecord(section) && Array.isArray(section.filters) ? section.filters : [])) : [];
  return [...icon, ...filters].flatMap((entry) => (isRecord(entry) && text(entry.name) ? [entry.name as string] : []));
}

function requestsOf(dto: SiteEntityDTO): string[] {
  const { sections } = isRecord(dto.request_filters) ? dto.request_filters : {} as Record<string, unknown>;
  if (!Array.isArray(sections)) return [];
  const names = sections.flatMap((section) => isRecord(section) && section.active !== false && Array.isArray(section.filters) ? section.filters : [])
    .flatMap((entry) => isRecord(entry) && text(entry.name) && (entry.count === undefined || Number(entry.count) > 0) ? [entry.name as string] : []);
  return [...new Set(names)];
}

/**
 * Items a player wrote into the name of a station: every icon (`[item=iron-plate]`), or, without icons, the last item in
 * words (`iron-plate`, "Iron plate"). The words before it name the place: "Workshop iron-plate coal unload" brings coal.
 */
export function itemsInName(name: string, isMaterial: (id: string) => boolean): string[] {
  const icons = [...name.matchAll(/\[(?:item|fluid|img)=(?:(?:item|fluid)[/.])?([a-z0-9-]+)[^\]]*\]/g)].map((match) => match[1]!).filter(isMaterial);
  if (icons.length) return [...new Set(icons)];
  let last: string | undefined;
  const words = name.replace(/\[[^\]]*\]/g, ' ').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (let at = 0; at < words.length;) {
    let length = Math.min(5, words.length - at);
    while (length && !isMaterial(words.slice(at, at + length).join('-'))) length--;
    if (length) last = words.slice(at, at + length).join('-');
    at += length || 1;
  }
  return last ? [last] : [];
}

/** The entities of a layout that the catalog knows. */
export function knownEntities({ spatial, unknown }: SiteLayout, catalog: IGameDataCatalog): PlacedEntity[] {
  return spatial.entities.filter(({ prototypeId }) => {
    if (unknown.has(prototypeId)) return false;
    try {
      catalog.getEntity(prototypeId);
      return true;
    } catch {
      return false;
    }
  });
}

/** Who takes, makes and moves what in a base: read from the blueprint and the map alone, without guessing. */
export function buildBaseModel(input: BaseReadingInput): BaseModel {
  const { blueprint, layout, catalog, recipes, ores = {}, mining: { wellYield = 1, productivityBonus = 0 } = {} } = input;
  const dtos = blueprint.entities ?? [];
  const entities = knownEntities(layout, catalog);
  const spatial: SpatialBlueprintIR = { ...layout.spatial, entities };
  const network = buildLaneNetwork(spatial, catalog);
  const { nodes, edges, byTile, tileKey } = network;
  const protos = new Map(entities.map((entity) => [entity.id, entityPrototype(catalog, entity)]));
  const protoOf = (entity: PlacedEntity) => protos.get(entity.id)!;

  const tiles = new Map<number, PlacedEntity>();
  for (const entity of entities) {
    const { width, height } = getEntityFootprint(protoOf(entity), entity.dir);
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) tiles.set(siteCell(entity.tx + dx, entity.ty + dy), entity);
  }
  let holders = 2 * nodes.length;
  const accepts = new Map<Holder, ReadonlySet<string>>();
  const drains = new Set<Holder>();
  const steamPipes = new Set<Holder>();
  const links: BaseLink[] = [];
  const sources: OutsideSource[] = [];
  const materials = new Set(recipes.flatMap(({ ingredients, results }) => [...ingredients, ...results]).map(({ itemId }) => itemId));
  const raw = new Set((catalog.listResources?.() ?? []).flatMap(({ results }) => results.map(({ itemId }) => itemId)));
  const isRecycler = (machine: BaseMachine | undefined) => {
    const [first] = machine?.open?.recipes ?? [];
    return first !== undefined && ejectsProducts({ recipeId: first.id, inputs: first.ingredients.map(({ itemId, isFluid }) => ({ itemId, isFluid, ratePerSec: 0 })) }, catalog);
  };
  const solids = (recipe: RecipePrototype) => recipe.ingredients.filter(({ isFluid }) => !isFluid);

  // Pipes first: machines and wells name the fluid of their network.
  const isWetDrill = (entity: PlacedEntity) => Boolean(protoOf(entity).mining?.dropTile) && Object.entries(ores[entity.id] ?? {})
    .some(([id, count]) => count > 0 && catalog.getResource?.(id)?.requiredFluid);
  const pipeNet = joinPipes(entities, protoOf, layout, isWetDrill);
  const netHolder = new Map<number, Holder>();
  const netFluid = new Map<Holder, string>();
  const netAt = (tx: number, ty: number, side: CardinalDir, itemId?: string): Holder | undefined => {
    const net = pipeNet.at(tx, ty, side);
    if (net === undefined) return undefined;
    let holder = netHolder.get(net);
    if (holder === undefined) netHolder.set(net, holder = holders++);
    if (itemId && !netFluid.has(holder)) netFluid.set(holder, itemId);
    return holder;
  };
  const madeIn = new Set<Holder>();

  // Machines.
  const byCategory = new Map<string, RecipePrototype[]>();
  for (const recipe of recipes) {
    for (const category of new Set([recipe.category, ...recipe.additionalCategories ?? []])) {
      const list = byCategory.get(category);
      if (list) list.push(recipe);
      else byCategory.set(category, [recipe]);
    }
  }
  const recipeById = new Map(recipes.map((recipe) => [recipe.id, recipe]));
  const effectsAt = spatialMachineEffects(spatial, catalog);
  const fuelsOf = (proto: EntityPrototype): string[] => [...materials].filter((itemId) =>
    catalog.getFuelValueMJ?.(itemId) && (catalog.getFuelCategories?.(itemId) ?? ['chemical']).some((kind) => (proto.fuelCategories ?? ['chemical']).includes(kind))).sort();
  const fuelCache = new Map<string, string[]>();
  const fuelOf = (proto: EntityPrototype, powerKW: number | undefined): BaseMachine['fuel'] => {
    if (!powerKW || proto.energySourceType !== 'burner') return undefined;
    let itemIds = fuelCache.get(proto.id);
    if (!itemIds) fuelCache.set(proto.id, itemIds = fuelsOf(proto));
    if (!itemIds.length) return undefined;
    const kind = proto.fuelCategories?.[0] ?? 'chemical';
    const usual = catalog.defaults?.fuelItemIds?.[kind] ?? catalog.defaults?.fuelItemId ?? itemIds[0]!;
    return { itemIds, usual: itemIds.includes(usual) ? usual : itemIds[0]!, perSecond: (itemId) => powerKW / (1000 * catalog.getFuelValueMJ!(itemId)!) };
  };
  const machines: BaseMachine[] = [];
  const machineOf = new Map<number, BaseMachine>();
  const add = (machine: BaseMachine, takes: Iterable<string>) => {
    machines.push(machine);
    machineOf.set(machine.entity.id, machine);
    accepts.set(machine.input, new Set([...takes, ...machine.fuel?.itemIds ?? []]));
  };

  const unknownDrills: Array<{ entity: PlacedEntity; machine: BaseMachine; rates: Map<string, number> }> = [];
  // Offshore pumps go last: what they pump depends on the planet, and the machines on the pipe name it.
  for (const entity of [...entities.filter((one) => !protoOf(one).offshorePump), ...entities.filter((one) => protoOf(one).offshorePump)]) {
    const proto = protoOf(entity);
    const own = { input: holders, output: holders + 1 };
    if (proto.craftingSpeed && proto.craftingCategories?.length) {
      holders += 2;
      const process = (recipe: RecipePrototype): BaseProcess => {
        const effects = effectsAt(entity, recipe.id);
        const crafts = effects.craftingSpeed / recipe.craftTimeSec;
        const productivity = recipeProductivity(recipe, effects);
        let ports: ReturnType<typeof getActiveFluidPorts> = [];
        try {
          ports = getActiveFluidPorts(proto, recipe, entity.dir);
        } catch {
          // A recipe the machine has no openings for: its fluids are simply not connected.
        }
        const flow = ({ itemId, isFluid }: { itemId: string; isFluid: boolean }, ratePerSecond: number, role: 'input' | 'output'): BaseFlow => {
          const inside = role === 'input' ? own.input : own.output;
          if (!isFluid) return { holder: inside, itemId, ratePerSecond };
          const port = ports.filter((entry) => entry.role === role && entry.itemId === itemId)
            .map(({ dx, dy, side }) => netAt(entity.tx + dx, entity.ty + dy, side, itemId)).find((holder) => holder !== undefined);
          if (port !== undefined && role === 'output') madeIn.add(port);
          return { holder: port ?? inside, itemId, ratePerSecond };
        };
        const drain = proto.sciencePackDrainRate ?? 1;
        return {
          recipeId: recipe.id,
          takes: recipe.ingredients.map((entry) => flow(entry, crafts * entry.amount * drain, 'input')),
          gives: proto.retainsProducts || isLab(proto) || isRocketSilo(proto) ? []
            : recipe.results.map((entry) => flow(entry, crafts * productiveAmount(entry, productivity), 'output'))
        };
      };
      const fuel = fuelOf(proto, proto.burnerPowerKW && proto.burnerPowerKW * effectsAt(entity).consumption);
      const recipe = entity.recipeId === undefined ? undefined : recipeById.get(entity.recipeId);
      if (recipe) add({ entity, ...own, processes: [process(recipe)], ...(fuel && { fuel }) }, solids(recipe).map(({ itemId }) => itemId));
      else if (entity.recipeId === undefined && (proto.category === EntityRole.furnace || isLab(proto))) {
        const known = proto.craftingCategories.flatMap((category) => byCategory.get(category) ?? []);
        const fits = [...new Set(known.flatMap(solids).map(({ itemId }) => itemId))];
        const expects = fits.length > MANY_ITEMS ? fits.filter((itemId) => raw.has(itemId)) : fits;
        add({ entity, ...own, processes: [], ...(fuel && { fuel }), open: { kind: isLab(proto) ? 'by-packs' : 'by-input', recipes: known, expects, process } }, fits);
      } else add({ entity, ...own, processes: [], problem: entity.recipeId === undefined ? 'no-recipe' : 'unknown-recipe' }, []);
      continue;
    }
    if (proto.mining) {
      holders += 2;
      const { mining } = proto;
      const under = Object.entries(ores[entity.id] ?? {}).filter(([, count]) => count > 0).sort(([a], [b]) => (a < b ? -1 : 1));
      const total = under.reduce((sum, [, count]) => sum + count, 0);
      const { craftingSpeed: speed, productivity, consumption } = effectsAt(entity);
      const fuel = fuelOf(proto, proto.burnerPowerKW && proto.burnerPowerKW * consumption);
      const port = (itemId?: string) => (proto.fluidBoxes ?? []).map((box) => getRotatedFluidBox(proto, box, entity.dir))
        .map(({ dx, dy, side }) => netAt(entity.tx + dx, entity.ty + dy, side, itemId)).find((holder) => holder !== undefined);
      const digs = (id: string, share: number) => {
        const resource = catalog.getResource?.(id);
        if (!resource || !mining.resourceCategories.includes(resource.category)) return undefined;
        const operations = share * (resource.infinite ? wellYield : 1) * speed * mining.miningSpeed / resource.miningTimeSec;
        const wet = resource.requiredFluid;
        return {
          takes: wet ? [{ holder: port(wet.fluidId) ?? own.input, itemId: wet.fluidId, ratePerSecond: operations * wet.amount / 10 }] : [],
          gives: resource.results.map(({ itemId, amount, isFluid }): BaseFlow => {
            const net = isFluid ? port(itemId) : undefined;
            if (net !== undefined) madeIn.add(net);
            return { holder: net ?? own.output, itemId, ratePerSecond: operations * amount * (1 + productivity + productivityBonus) };
          })
        };
      };
      const parts = under.flatMap(([id, count]) => digs(id, count / total) ?? []);
      const machine: BaseMachine = {
        entity, ...own, ...(fuel && { fuel }),
        processes: parts.length ? [{ takes: parts.flatMap(({ takes }) => takes), gives: parts.flatMap(({ gives }) => gives) }] : []
      };
      add(machine, []);
      if (!parts.length) {
        const kinds = (catalog.listResources?.() ?? []).flatMap((resource) => {
          const dug = digs(resource.id, 1);
          return dug ? dug.gives.map(({ itemId, ratePerSecond }) => [itemId, ratePerSecond] as const) : [];
        });
        if (kinds.length) unknownDrills.push({ entity, machine, rates: new Map(kinds) });
      }
      continue;
    }
    if (proto.offshorePump) {
      const [box] = proto.fluidBoxes ?? [];
      const opening = box && getRotatedFluidBox(proto, box, entity.dir);
      const net = opening && netAt(entity.tx + opening.dx, entity.ty + opening.dy, opening.side);
      const itemId = net === undefined ? undefined : netFluid.get(net);
      if (net === undefined || itemId === undefined) continue;
      holders += 2;
      madeIn.add(net);
      add({ entity, ...own, processes: [{ takes: [], gives: [{ holder: net, itemId, ratePerSecond: proto.fluidCapacity ?? 1200 }] }] }, []);
      continue;
    }
    const profile = proto.powerSource?.kind === 'fluid-heater' ? proto.powerSource : undefined;
    const heater = profile?.inputFluidId && profile.outputFluidId ? { ...profile, inputFluidId: profile.inputFluidId, outputFluidId: profile.outputFluidId } : undefined;
    const burns = fuelOf(proto, heater?.consumptionKW ?? proto.burnerPowerKW);
    if (heater || burns) {
      holders += 2;
      const boxes = (proto.fluidBoxes ?? []).map((box) => getRotatedFluidBox(proto, box, entity.dir));
      const net = (role: string, itemId: string) => boxes.filter((box) => box.role === role)
        .map(({ dx, dy, side }) => netAt(entity.tx + dx, entity.ty + dy, side, itemId)).find((holder) => holder !== undefined);
      const takes: BaseFlow[] = [];
      const gives: BaseFlow[] = [];
      if (heater) {
        const steam = net('output', heater.outputFluidId);
        const water = net('input-output', heater.inputFluidId);
        // Ten units of steam come from one of water.
        if (water !== undefined) takes.push({ holder: water, itemId: heater.inputFluidId, ratePerSecond: heater.outputFluidPerSecond / 10 });
        if (steam !== undefined) {
          gives.push({ holder: steam, itemId: heater.outputFluidId, ratePerSecond: heater.outputFluidPerSecond });
          madeIn.add(steam);
          drains.add(steam);
          steamPipes.add(steam);
        }
      }
      add({ entity, ...own, processes: [{ takes, gives }], ...(burns && { fuel: burns }) }, []);
    }
  }

  // Trains: arms reach the track behind a stop.
  const stations: BaseStation[] = [];
  const stationAt = new Map<number, { station: BaseStation; distance: number }>();
  const isMaterial = (id: string) => materials.has(id);
  for (const entity of entities) {
    if (catalog.getRailway?.(entity.prototypeId)?.kind !== 'stop') continue;
    const station: BaseStation = { entity, name: text(dtos[entity.id - 1]!.station) ?? '', unload: holders++, load: holders++ };
    stations.push(station);
    drains.add(station.load);
    // The stop stands to the right of its track, seen by the driver.
    const [ax, ay] = directionStep[entity.dir];
    const corner = { x: entity.tx + 2 * ay, y: entity.ty - 2 * ax };
    for (let back = 0; back < TRAIN_TILES; back++) {
      const row = [0, 1].map((across) => ({
        x: corner.x + (ax ? (ax > 0 ? 1 - back : back) : across), y: corner.y + (ay ? (ay > 0 ? 1 - back : back) : across)
      }));
      if (!row.some(({ x, y }) => layout.track.has(siteCell(x, y)))) break;
      for (const { x, y } of row) {
        const known = stationAt.get(siteCell(x, y));
        if (!known || known.distance > back) stationAt.set(siteCell(x, y), { station, distance: back });
      }
    }
  }
  let nameless: { unload: Holder; load: Holder } | undefined;

  // Chests and robots.
  const stores: BaseStore[] = [];
  const storeOf = new Map<number, Holder>();
  let robots: Holder | undefined;
  const requested = new Set<string>();
  const silent = new Set<Holder>();
  for (const entity of entities) {
    const { container } = protoOf(entity);
    if (!container) continue;
    const holder = holders++;
    const mode = container.logisticMode;
    stores.push({ entity, holder, isRequester: mode === 'requester' || mode === 'buffer' });
    storeOf.set(entity.id, holder);
    if (!mode) continue;
    robots ??= holders++;
    if (mode !== 'requester') links.push({ from: [holder], to: robots, ratePerSecond: Infinity });
    if (mode === 'requester' || mode === 'buffer') {
      const wanted = requestsOf(dtos[entity.id - 1]!);
      if (!wanted.length && mode === 'requester') silent.add(holder);
      if (wanted.length) links.push({ from: [robots], to: holder, ratePerSecond: Infinity, only: new Set(wanted) });
      for (const itemId of wanted) requested.add(itemId);
    }
  }
  if (robots !== undefined && requested.size) sources.push({ id: 'robots', kind: 'robots', tx: 0, ty: 0, holders: [robots], named: [...requested].sort() });

  // Arms and the chutes of drills.
  const dropsOn = new Set<LaneNode>();
  const filled = new Set<Holder>();
  const emptied = new Set<Holder>();
  const usedTrains = new Map<Holder, { id: number; tx: number; ty: number }>();
  const target = (tx: number, ty: number, from: CardinalDir, isArm: boolean): Holder | undefined => {
    const node = byTile.get(tileKey(tx, ty));
    if (node) {
      dropsOn.add(node);
      // An arm reaches over to the far lane; a drill pours onto the near one.
      const far = laneFromSide(from, node.dir);
      return laneHolder(node, isArm ? far : 1 - far as LaneIndex);
    }
    const entity = tiles.get(siteCell(tx, ty));
    if (entity) return machineOf.get(entity.id)?.input ?? storeOf.get(entity.id);
    if (!layout.track.has(siteCell(tx, ty))) return undefined;
    const holder = stationAt.get(siteCell(tx, ty))?.station.load ?? (nameless ??= { unload: holders++, load: holders++ }).load;
    drains.add(holder);
    return holder;
  };
  const origin = (tx: number, ty: number, arm: PlacedEntity): Holder[] | undefined => {
    const node = byTile.get(tileKey(tx, ty));
    if (node) return [laneHolder(node, 0), laneHolder(node, 1)];
    const entity = tiles.get(siteCell(tx, ty));
    if (entity) {
      const machine = machineOf.get(entity.id);
      // Laboratories hand their packs on.
      if (machine) return machine.open?.kind === 'by-packs' ? [machine.input] : [machine.output];
      const store = storeOf.get(entity.id);
      return store === undefined ? undefined : [store];
    }
    if (!layout.track.has(siteCell(tx, ty))) return undefined;
    const holder = stationAt.get(siteCell(tx, ty))?.station.unload ?? (nameless ??= { unload: holders++, load: holders++ }).unload;
    if (!usedTrains.has(holder)) usedTrains.set(holder, { id: arm.id, tx, ty });
    return [holder];
  };
  for (const entity of entities) {
    const proto = protoOf(entity);
    if (isInserter(proto)) {
      const [dx, dy] = directionStep[entity.dir];
      const reach = inserterReach(entity.prototypeId);
      const from = origin(entity.tx + reach * dx, entity.ty + reach * dy, entity);
      const to = target(entity.tx - reach * dx, entity.ty - reach * dy, entity.dir, true);
      if (!from || to === undefined) continue;
      const onBelt = from[0]! < 2 * nodes.length || to < 2 * nodes.length;
      const rate = (onBelt ? beltTransferRate(proto) : proto.directItemsPerSecond ?? beltTransferRate(proto)) || SLOW_ARM;
      links.push({ from, to, ratePerSecond: rate, armId: entity.id, ...armFilter(dtos[entity.id - 1]!) });
      filled.add(to);
      for (const holder of from) emptied.add(holder);
    } else if (isRecycler(machineOf.get(entity.id))) {
      const drop = ejectionTile(proto, entity);
      const to = target(drop.tx, drop.ty, oppositeDirection[entity.dir], false);
      if (to === undefined) continue;
      links.push({ from: [machineOf.get(entity.id)!.output], to, ratePerSecond: Infinity });
      filled.add(to);
    } else if (proto.mining?.dropTile) {
      const { dropTile } = proto.mining;
      const drop = getRotatedFluidBox(proto, { ...dropTile, side: 'N', role: 'output' }, entity.dir);
      const to = target(entity.tx + drop.dx, entity.ty + drop.dy, oppositeDirection[entity.dir], false);
      if (to === undefined) continue;
      links.push({ from: [machineOf.get(entity.id)!.output], to, ratePerSecond: Infinity });
      filled.add(to);
    }
  }

  // Drills over unknown ground that share a belt dig the same ore.
  const run = joinRuns(nodes.length, edges.map(({ from, to }) => [from.index, to.index] as const));
  const fields = new Map<string, typeof unknownDrills>();
  for (const drill of unknownDrills) {
    const to = links.find(({ from }) => from[0] === drill.machine.output)?.to;
    const field = `${drill.entity.prototypeId}:${to === undefined ? `alone${drill.entity.id}` : to < 2 * nodes.length ? run(to >> 1) : `h${to}`}`;
    const list = fields.get(field);
    if (list) list.push(drill);
    else fields.set(field, [drill]);
  }
  for (const field of fields.values()) {
    const { entity: { tx, ty }, rates, machine } = field[0]!;
    // Wells give a fluid, whose name the pipes know.
    if (!protoOf(machine.entity).mining!.dropTile) continue;
    sources.push({ id: `drills:${machine.entity.id}`, kind: 'drills', tx, ty, possible: new Set(rates.keys()), holders: field.map((drill) => drill.machine.output),
      rates: new Map([...rates.keys()].map((itemId) => [itemId, field.reduce((sum, drill) => sum + drill.rates.get(itemId)!, 0)])) });
  }

  for (const { entity: { id, tx, ty }, holder } of stores) {
    const isRobotFed = links.some(({ to, from }) => to === holder && from[0] === robots);
    if (emptied.has(holder) && !filled.has(holder) && !isRobotFed) sources.push({ id: `chest:${id}`, kind: 'chest', tx, ty, holders: [holder] });
  }
  for (const [holder, at] of usedTrains) {
    const station = stations.find(({ unload }) => unload === holder);
    const named = station && itemsInName(station.name, isMaterial);
    const { id, tx, ty } = station?.entity ?? at;
    sources.push({ id: `train:${id}`, kind: 'train', tx, ty, holders: [holder], ...(named?.length && { named }) });
  }

  // Belts that begin at nothing. A belt on which something is put before anything is taken begins there, not outside.
  const fed = new Set(edges.map(({ to }) => to));
  const next = new Map<LaneNode, LaneNode[]>();
  for (const { from, to } of edges) next.set(from, [...next.get(from) ?? [], to]);
  const begins: LaneNode[] = [];
  const incoming = new Map<LaneNode, number>();
  for (const { to } of edges) incoming.set(to, (incoming.get(to) ?? 0) + 1);
  for (const node of nodes) {
    if (fed.has(node)) continue;
    // A single tile behind a side-loaded belt only keeps that belt straight, so that the sides fill one lane each.
    const [first] = edges.filter(({ from }) => from === node);
    if (first?.mapping === 'keep' && first.to.kind !== EntityRole.splitter && edges.some(({ to, mapping }) => to === first.to && mapping !== 'keep')) continue;
    let at: LaneNode | undefined = node;
    let isFilledHere = false;
    while (at) {
      if (dropsOn.has(at)) {
        isFilledHere = true;
        break;
      }
      const ahead: LaneNode[] = next.get(at) ?? [];
      if (emptied.has(laneHolder(at, 0)) || ahead.length !== 1 || incoming.get(ahead[0]!) !== 1) break;
      at = ahead[0];
    }
    if (!isFilledHere) begins.push(node);
  }
  // A sign within two tiles names the belt that begins closest to it.
  const signs = new Map<LaneNode, Set<string>>();
  for (const { id, tx, ty } of layout.spatial.entities) {
    const items = signsOf(dtos[id - 1]!).filter(isMaterial);
    if (!items.length) continue;
    const near = begins.map((node) => ({ node, distance: Math.min(...node.halves.map((half) => Math.abs(half.tx - tx) + Math.abs(half.ty - ty))) }))
      .filter(({ distance }) => distance <= 2).sort((a, b) => a.distance - b.distance);
    if (!near[0] || near[1]?.distance === near[0].distance) continue;
    const named = signs.get(near[0].node) ?? new Set();
    for (const itemId of items) named.add(itemId);
    signs.set(near[0].node, named);
  }
  for (const node of begins) {
    const { id, tx, ty } = node.entity;
    const named = [...signs.get(node) ?? []].slice(0, 2);
    sources.push({ id: `belt:${id}`, kind: 'belt', tx, ty, holders: [laneHolder(node, 0), laneHolder(node, 1)], ...(named.length && { named }) });
  }

  // Pipes that nothing here fills.
  for (const net of pipeNet.drains) {
    const holder = netHolder.get(net);
    if (holder !== undefined) drains.add(holder);
  }
  const pipes: BasePipes[] = [];
  for (const [net, members] of pipeNet.members) {
    const holder = netHolder.get(net) ?? holders++;
    const itemId = netFluid.get(holder);
    pipes.push({ holder, entities: members, ...(itemId && { itemId }) });
    if (madeIn.has(holder) || !itemId) continue;
    const { id, tx, ty } = members[0]!;
    sources.push({ id: `fluid:${id}`, kind: 'fluid', tx, ty, holders: [holder], named: [itemId] });
  }
  sources.sort((a, b) => a.ty - b.ty || a.tx - b.tx || (a.id < b.id ? -1 : 1));

  return {
    spatial, network, holders, machines, links, sources, stations, stores, pipes, drains, steam: steamPipes, accepts,
    ...(nameless && { nameless: nameless.load }),
    entityAt: (tx, ty) => tiles.get(siteCell(tx, ty))
  };
}

/** Groups of numbers joined by pairs: returns the smallest member of a group. */
function joinRuns(count: number, pairs: ReadonlyArray<readonly [number, number]>): (index: number) => number {
  const parent = Int32Array.from({ length: count }, (_, i) => i);
  const find = (index: number) => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    for (let at = index; parent[at] !== root;) [at, parent[at]] = [parent[at]!, root];
    return root;
  };
  for (const [a, b] of pairs) {
    const [x, y] = [find(a), find(b)];
    if (x !== y) parent[Math.max(x, y)] = Math.min(x, y);
  }
  return find;
}

/** Pipes, tanks and pumps that share their fluid. `isPassing` — a drill that hands the acid of its ore on to the next one. */
function joinPipes(
  entities: readonly PlacedEntity[], protoOf: (entity: PlacedEntity) => EntityPrototype, layout: SiteLayout, isPassing: (entity: PlacedEntity) => boolean
) {
  const members: PlacedEntity[] = [];
  const passing = new Set<number>();
  const openings = new Map<string, number>();
  const tunnels = new Map<string, { index: number; dir: CardinalDir; reach: number; tx: number; ty: number }>();
  const loading = new Set<number>();
  const key = (tx: number, ty: number, side: CardinalDir) => `${tx},${ty}:${side}`;
  const sides = Object.keys(directionStep) as CardinalDir[];
  for (const entity of entities) {
    const proto = protoOf(entity);
    const { tx, ty, dir } = entity;
    if (isPipe(proto) || isUndergroundPipe(proto)) {
      const index = members.push(entity) - 1;
      for (const side of isPipe(proto) ? sides : [dir]) openings.set(key(tx, ty, side), index);
      if (isUndergroundPipe(proto)) tunnels.set(`${tx},${ty}`, { index, dir, reach: proto.maxUndergroundDistance ?? 0, tx, ty });
    } else if (isStorageTank(proto) || isPump(proto) || isPassing(entity)) {
      const index = members.push(entity) - 1;
      if (isPassing(entity)) passing.add(index);
      for (const box of proto.fluidBoxes ?? []) {
        const { dx, dy, side, role } = getRotatedFluidBox(proto, box, dir);
        openings.set(key(tx + dx, ty + dy, side), index);
        const [ax, ay] = directionStep[side];
        // A pump at a track fills a wagon.
        if (isPump(proto) && role === 'output' && layout.track.has(siteCell(tx + dx + ax, ty + dy + ay))) loading.add(index);
      }
    }
  }
  const pairs: Array<readonly [number, number]> = [];
  const beyond = (at: string, side: CardinalDir) => {
    const [tx, ty] = at.split(',').map(Number) as [number, number];
    const [dx, dy] = directionStep[side];
    return key(tx + dx, ty + dy, oppositeDirection[side]);
  };
  for (const [opening, index] of openings) {
    const [at, side] = opening.split(':') as [string, CardinalDir];
    const other = openings.get(beyond(at, side));
    if (other !== undefined) pairs.push([index, other]);
  }
  for (const { index, dir, reach, tx, ty } of tunnels.values()) {
    const [dx, dy] = directionStep[oppositeDirection[dir]];
    for (let distance = 1; distance <= reach; distance++) {
      const other = tunnels.get(`${tx + dx * distance},${ty + dy * distance}`);
      if (other?.dir !== oppositeDirection[dir]) continue;
      pairs.push([index, other.index]);
      break;
    }
  }
  const net = joinRuns(members.length, pairs);
  const groups = new Map<number, PlacedEntity[]>();
  members.forEach((entity, index) => {
    if (passing.has(index)) return;
    const group = groups.get(net(index));
    if (group) group.push(entity);
    else groups.set(net(index), [entity]);
  });
  return {
    members: groups,
    drains: new Set([...loading].map(net)),
    /** The network at an opening of a machine. */
    at: (tx: number, ty: number, side: CardinalDir): number | undefined => {
      const index = openings.get(beyond(`${tx},${ty}`, side));
      return index === undefined ? undefined : net(index);
    }
  };
}
