import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { directionStep } from '../grid/fluidGeometry.js';
import { inserterReach } from '../grid/inserterGeometry.js';
import { buildLaneNetwork } from '../grid/laneNetwork.js';
import type { LaneNetwork } from '../grid/laneNetwork.js';
import { readBase } from '../siteMap/baseReading.js';
import type { BaseAmount, BaseAnswer, BaseReading } from '../siteMap/baseReading.js';
import { findBottlenecks, FULL_LOAD, groupMachines, sumAmounts } from '../siteMap/blueprintAnalysis.js';
import { siteCell, siteLayout } from '../siteMap/siteLayout.js';
import type { SiteLayout } from '../siteMap/siteLayout.js';
import type { BlueprintUpgradeInput } from './blueprintUpgrade.js';
import { brokenTunnels, refusalOf } from './upgradeChecks.js';
import type { UpgradeRefusal } from './upgradeChecks.js';
import { upgradeRungs } from './upgradeRungs.js';
import type { UpgradeRungs } from './upgradeRungs.js';

/** What keeps the product from coming faster. */
export interface UpgradeLimit {
  /** `transport`: it comes too slowly, and no single arm or belt is full. */
  readonly kind: 'machines' | 'inserters' | 'belts' | 'input' | 'missing' | 'transport';
  /** What they make or carry. */
  readonly itemId: string;
  readonly entityIds: readonly number[];
  /** The buildings that limit, as they stand after the upgrade. */
  readonly prototypeIds: readonly string[];
  /**
   * Why they are not raised further: `top`: the game has nothing better for their place, `unresearched`: `next` is not
   * researched, `refused`: a replacement would break the blueprint. Without it they can be raised.
   */
  readonly block?: 'top' | 'unresearched' | 'refused';
  readonly next?: string;
}

/** The blueprint with some parts replaced. */
export interface UpgradeState {
  /** New names by the number of the entity. */
  readonly names: ReadonlyMap<number, string>;
  /** Wanted and not done. */
  readonly refusals: readonly UpgradeRefusal[];
  readonly reading: BaseReading;
  /** The product, per second. */
  readonly rate: number;
}

/** One calculation of the rates takes time in proportion to the buildings, so a search may make only so many. */
const MOST_READINGS = 80;
const FEWEST_READINGS = 24;
const MOST_BUILDINGS_READ = 150_000;

/** One blueprint, its inputs as they were, and its rates with any of its parts replaced. */
export class UpgradeScene {
  readonly rungs: UpgradeRungs;
  /** Entities the game data know; the rest stays as it is. */
  readonly known: readonly PlacedEntity[];
  readonly start: UpgradeState;
  private readonly layout: SiteLayout;
  private readonly byId: ReadonlyMap<number, PlacedEntity>;
  private readonly answers: Readonly<Record<string, BaseAnswer>>;
  private readonly states = new Map<string, UpgradeState>();
  private readonly mostReadings: number;

  constructor(private readonly input: BlueprintUpgradeInput, readonly productId: string | undefined) {
    const { blueprint, catalog, footprints, before, answers = {}, areFeedsRaised = false, ladder } = input;
    this.rungs = upgradeRungs(ladder, catalog);
    this.layout = siteLayout(blueprint, { catalog, footprints });
    const { spatial: { entities }, unknown } = this.layout;
    this.byId = new Map(entities.map((entity) => [entity.id, entity]));
    this.known = entities.filter(({ prototypeId }) => !unknown.has(prototypeId) && isInCatalog(prototypeId, catalog));
    this.answers = sameInputs(before.reading, answers, areFeedsRaised);
    this.start = { names: new Map(), refusals: [], reading: before.reading, rate: this.rateIn(before.reading) };
    this.states.set('', this.start);
    this.mostReadings = Math.min(MOST_READINGS, Math.max(FEWEST_READINGS, Math.floor(MOST_BUILDINGS_READ / Math.max(1, entities.length))));
  }

  entity(id: number): PlacedEntity {
    return this.byId.get(id)!;
  }

  nameIn({ names }: Pick<UpgradeState, 'names'>, id: number): string {
    return names.get(id) ?? this.entity(id).prototypeId;
  }

  /** The next step of the ladder, researched or not. */
  nextOf(prototypeId: string): string | undefined {
    const next = this.rungs.get(prototypeId)?.next;
    return next !== undefined && this.rungs.has(next) ? next : undefined;
  }

  isResearched(prototypeId: string): boolean {
    return this.input.isResearched?.(prototypeId) ?? true;
  }

  layoutOf({ names }: Pick<UpgradeState, 'names'>): SiteLayout {
    const { spatial } = this.layout;
    const entities = spatial.entities.map((entity) => (names.has(entity.id) ? { ...entity, prototypeId: names.get(entity.id)! } : entity));
    return { ...this.layout, spatial: { ...spatial, entities } satisfies SpatialBlueprintIR };
  }

  /** Belts, tunnels and splitters as they stand in the pasted blueprint. */
  startLanes(): LaneNetwork {
    return buildLaneNetwork({ ...this.layout.spatial, entities: [...this.known] }, this.input.catalog);
  }

  get areFeedsRaised(): boolean {
    return this.input.areFeedsRaised ?? false;
  }

  /** This share of the calculations is used up. */
  isSpent(share = 1): boolean {
    return this.states.size > this.mostReadings * share;
  }

  /** Replaces what does not break the blueprint and calculates the rates. */
  stateWith(wanted: ReadonlyMap<number, string>): UpgradeState {
    const { names, refusals } = this.check(wanted);
    const key = [...names].map(([id, name]) => `${id}:${name}`).join();
    const found = this.states.get(key);
    if (found) return { ...found, refusals };
    const { blueprint, catalog, recipes, onReading } = this.input;
    const reading = readBase({ blueprint, layout: this.layoutOf({ names }), catalog, recipes, answers: this.answers, areChestsEmptied: true });
    const state = { names, refusals, reading, rate: this.rateIn(reading) };
    this.states.set(key, state);
    onReading?.(this.states.size - 1, Math.max(...[...this.states.values()].map(({ rate }) => rate)));
    return state;
  }

  private rateIn({ outputs }: BaseReading): number {
    return sumAmounts(outputs).find(({ itemId }) => itemId === this.productId)?.ratePerSecond ?? 0;
  }

  private check(wanted: ReadonlyMap<number, string>): Pick<UpgradeState, 'names' | 'refusals'> {
    const { catalog } = this.input;
    const names = new Map<number, string>();
    const refusals: UpgradeRefusal[] = [];
    const refuse = ({ id, tx, ty, prototypeId }: PlacedEntity, reason: UpgradeRefusal['reason'], meets?: PlacedEntity) => refusals.push({
      entityId: id, tx, ty, from: prototypeId, to: wanted.get(id)!, reason, ...(meets && { meets: { tx: meets.tx, ty: meets.ty } })
    });
    for (const entity of this.known) {
      const to = wanted.get(entity.id);
      if (to === undefined || to === entity.prototypeId) continue;
      const reason = this.isResearched(to) ? refusalOf(entity, to, catalog) : 'unresearched';
      if (reason) refuse(entity, reason);
      else names.set(entity.id, to);
    }
    for (const { entity, meets } of brokenTunnels(this.known, names, catalog)) {
      refuse(entity, 'tunnel', meets);
      names.delete(entity.id);
    }
    return { names, refusals: refusals.sort((a, b) => a.entityId - b.entityId) };
  }

  /** What limits the product in this state and why it is not raised. */
  limitOf(state: UpgradeState): UpgradeLimit | undefined {
    const { reading } = state;
    const [cause] = this.productId === undefined ? [] : findBottlenecks(reading, groupMachines(reading), this.productId);
    if (!cause) return undefined;
    const limit = (kind: UpgradeLimit['kind'], entityIds: readonly number[], itemId = cause.itemId): UpgradeLimit => ({
      kind, itemId, entityIds, prototypeIds: [...new Set(entityIds.map((id) => this.nameIn(state, id)))].sort(), ...this.blockOf(kind, entityIds, state)
    });
    if (cause.kind === 'machines' || cause.kind === 'missing') return limit(cause.kind, cause.entityIds);
    if (cause.kind === 'input') {
      return limit('input', reading.inputs.flatMap(({ id, kind, itemIds }) => (kind === 'belt' && itemIds.includes(cause.itemId) ? [Number(id.slice(id.indexOf(':') + 1))] : [])));
    }
    const near = new Set(cause.entityIds);
    // One idle machine may lack an ingredient while all others wait for the product to be taken away.
    for (const itemId of new Set([cause.itemId, this.productId!])) {
      const full = fullArms(reading).filter(({ amounts }) => amounts.some((amount) => amount.itemId === itemId)).map(({ entityId }) => entityId);
      const beside = full.filter((id) => armPlaces(this.entity(id), reading).some((place) => place && near.has(place.entityId)));
      if (full.length) return limit('inserters', beside.length ? beside : full, itemId);
      const lanes = fullBelts(reading, itemId);
      if (lanes.length) return limit('belts', lanes, itemId);
    }
    return limit('transport', cause.entityIds);
  }

  private blockOf(kind: UpgradeLimit['kind'], entityIds: readonly number[], state: UpgradeState): Pick<UpgradeLimit, 'block' | 'next'> {
    if ((kind === 'input' && !this.areFeedsRaised) || kind === 'missing' || kind === 'transport') return {};
    const open = entityIds.flatMap((id) => {
      const next = this.nextOf(this.nameIn(state, id));
      return next === undefined ? [] : [{ id, next }];
    });
    if (!open.length) return entityIds.length ? { block: 'top' } : {};
    if (!open.some(({ next }) => this.isResearched(next))) return { block: 'unresearched', next: open[0]!.next };
    const refused = new Set(state.refusals.map(({ entityId }) => entityId));
    return open.every(({ id }) => refused.has(id)) ? { block: 'refused' } : {};
  }
}

function isInCatalog(prototypeId: string, catalog: IGameDataCatalog): boolean {
  try {
    catalog.getEntity(prototypeId);
    return true;
  } catch {
    return false;
  }
}

/** Answers that keep every input as it was: the same items, and no more of them than before. */
function sameInputs({ inputs }: BaseReading, answers: Readonly<Record<string, BaseAnswer>>, areFeedsRaised: boolean): Record<string, BaseAnswer> {
  const same: Record<string, BaseAnswer> = { ...answers };
  for (const { id, kind, itemIds, amounts } of inputs) {
    if (!itemIds.length) continue;
    const limits = amounts.map(({ limit }) => limit);
    const own = answers[id]?.ratePerSecond;
    // Chests, trains and pipes bring any amount, drills as much as they dig; only a belt is as fast as its tier.
    const ratePerSecond = own ?? (kind === 'belt' && !areFeedsRaised && limits.length && limits.every((limit) => limit !== undefined)
      ? limits.reduce((sum, limit) => sum + limit, 0) : undefined);
    same[id] = { items: itemIds, ...(ratePerSecond !== undefined && { ratePerSecond }) };
  }
  return same;
}

export const totalOf = (amounts: readonly BaseAmount[]) => amounts.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0);
const fullArms = ({ arms = [] }: BaseReading) => arms.filter(({ limit, amounts }) => totalOf(amounts) >= FULL_LOAD * limit);

/** Belts with a lane that carries all it can, `itemId` among it. */
function fullBelts({ places }: BaseReading, itemId?: string): number[] {
  return places.flatMap((place) => (place.kind === 'belt' && place.lanes.some((lane) => (itemId === undefined || lane.some((amount) => amount.itemId === itemId && amount.ratePerSecond > 0))
    && totalOf(lane) >= FULL_LOAD * place.laneLimit) ? [place.entityId] : []));
}

/** Everything that works as fast as it can. */
export function busyIds(reading: BaseReading): Set<number> {
  const machines = reading.places.flatMap((place) => (place.kind === 'machine' && place.state === 'works' ? [place.entityId] : []));
  return new Set([...machines, ...fullBelts(reading), ...fullArms(reading).map(({ entityId }) => entityId)]);
}

/** What an arm takes from and what it puts into. */
export function armPlaces({ prototypeId, tx, ty, dir }: PlacedEntity, { places, cells }: BaseReading) {
  const [dx, dy] = directionStep[dir];
  const reach = inserterReach(prototypeId);
  return [reach, -reach].map((distance) => places[cells.get(siteCell(tx + dx * distance, ty + dy * distance)) ?? -1]);
}
