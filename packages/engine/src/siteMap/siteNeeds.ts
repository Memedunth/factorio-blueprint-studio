import type { IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { computeBlueprintMetrics } from '../blueprintMetrics.js';
import type { BaseAmount, BasePlace, BaseReading } from './baseReading.js';
import type { SiteLayout } from './siteLayout.js';

/** The base or a block placed beside it, as `readBase` reads it. */
export interface SitePart {
  readonly id: string;
  readonly isBase: boolean;
  readonly reading: BaseReading;
}

/** An item that somebody on the site asks for from outside itself. */
export interface SiteNeed {
  readonly itemId: string;
  readonly needed: number;
  /** What the rest of the site can give: what leaves it now, idle machines and the unused part of its inputs. */
  readonly covered: number;
  readonly missing: number;
  /** Part of the cover counts on belts or trains of the base being full, which a blueprint cannot tell. */
  readonly isAssumed: boolean;
  readonly askedBy: ReadonlyArray<{ readonly partId: string; readonly ratePerSecond: number }>;
}

export interface SiteNeeds {
  /** What placed blocks take and what machines of the base lack; the largest gaps first. */
  readonly needs: readonly SiteNeed[];
  /** Machines of the base lack these although the base has them: they do not reach the machines. */
  readonly unreached: readonly BaseAmount[];
  /** What the base takes from outside its blueprint and does not make up for itself. */
  readonly outside: readonly BaseAmount[];
  /** Inputs the site could not name: the lists leave them out. */
  readonly unclear: ReadonlyArray<{ readonly partId: string; readonly count: number }>;
}

/** Rates below this are rounding, not needs. */
const LEAST = 0.005;
/** A gap this small beside the need itself is within the error of the reading. */
const SHARE = 0.02;

type Amounts = Map<string, number>;
const add = (to: Amounts, itemId: string, amount: number) => to.set(itemId, (to.get(itemId) ?? 0) + amount);
type MachinePlace = Extract<BasePlace, { kind: 'machine' }>;

/** What one part takes from outside and what it lacks inside. */
function demandsOf({ reading, isBase }: SitePart) {
  const brought: Amounts = new Map();
  const byTrain: Amounts = new Map();
  for (const { kind, status, amounts } of reading.inputs) {
    if (kind === 'drills' || status === 'unused' || status === 'ask') continue;
    for (const { itemId, ratePerSecond } of amounts) add(kind === 'train' ? byTrain : brought, itemId, ratePerSecond);
  }
  const loaded: Amounts = new Map();
  for (const place of reading.places) if (place.kind === 'station') for (const { itemId, ratePerSecond } of place.loads) add(loaded, itemId, ratePerSecond);
  const outside: Amounts = new Map(brought);
  const lacking: Amounts = new Map();
  for (const [itemId, amount] of byTrain) {
    // Trains of a base go round: what it loads at one station it unloads at another.
    const own = loaded.get(itemId) ?? 0;
    const left = amount - own;
    if (left > Math.max(LEAST, own * SHARE)) add(own > 0 && isBase ? lacking : outside, itemId, left);
  }
  // Drills whose ore the player named are inputs already.
  const dug = new Set(reading.inputs.flatMap(({ kind, itemIds }) => (kind === 'drills' ? itemIds : [])));
  const isInput = ({ takes, gives }: MachinePlace) => !takes.length && gives.length > 0 && gives.every(({ itemId }) => dug.has(itemId));
  const machines = reading.places.filter((place): place is MachinePlace => place.kind === 'machine' && place.isCertain && !isInput(place));
  const hungry = machines.filter(({ state }) => state === 'short');
  // A machine that lacks something itself is not the cause: its own needs are.
  const slowed = new Set(hungry.flatMap(({ gives }) => gives.map(({ itemId }) => itemId)));
  for (const { lacks } of hungry) for (const { itemId, ratePerSecond } of lacks) if (!slowed.has(itemId)) add(lacking, itemId, ratePerSecond);
  const uses = new Map(reading.totals.map(({ itemId, used }) => [itemId, used]));
  for (const [itemId, amount] of lacking) if (amount <= (uses.get(itemId) ?? 0) * SHARE) lacking.delete(itemId);
  return { outside, lacking, machines };
}

interface Idle { readonly takes: readonly BaseAmount[]; readonly gives: number; left: number }

/** Everything the site could still give. */
class Spare {
  private leaving: Amounts = new Map();
  private known: Amounts = new Map();
  private assumed: Amounts = new Map();
  private readonly endless = new Set<string>();
  private readonly idle = new Map<string, Idle[]>();
  /** Set when a cover counted on something a blueprint cannot tell. */
  isAssumed = false;

  constructor(parts: ReadonlyArray<{ part: SitePart; machines: readonly MachinePlace[] }>) {
    for (const { part: { reading, isBase }, machines } of parts) {
      const balance: Amounts = new Map();
      for (const { itemId, made, used } of reading.totals) add(balance, itemId, made - used);
      // What a new block takes in is a wish, not a stock.
      for (const { kind, amounts, isRateKnown } of isBase ? reading.inputs : []) {
        for (const { itemId, ratePerSecond, limit } of amounts) {
          if (kind !== 'train') add(balance, itemId, ratePerSecond);
          if (limit === undefined) this.endless.add(itemId);
          else if (limit > ratePerSecond) add(isRateKnown ? this.known : this.assumed, itemId, limit - ratePerSecond);
        }
      }
      for (const [itemId, amount] of balance) if (amount > LEAST) add(this.leaving, itemId, amount);
      const groups = new Map<string, { takes: Amounts; gives: Amounts }>();
      for (const { state, prototypeId, recipeId, takes, gives } of machines) {
        if (state !== 'waits' && state !== 'works') continue;
        const key = `${prototypeId}|${recipeId}`;
        const group = groups.get(key) ?? { takes: new Map(), gives: new Map() };
        groups.set(key, group);
        for (const { itemId, ratePerSecond, fullRate } of takes) add(group.takes, itemId, fullRate - ratePerSecond);
        for (const { itemId, ratePerSecond, fullRate } of gives) add(group.gives, itemId, fullRate - ratePerSecond);
      }
      for (const { takes, gives } of groups.values()) {
        const share = { left: 1 };
        for (const [itemId, amount] of gives) {
          if (amount <= LEAST) continue;
          const entry: Idle = {
            takes: [...takes].map(([id, ratePerSecond]) => ({ itemId: id, ratePerSecond })), gives: amount,
            // Products of one recipe come together: what is drawn for one is spent for all.
            get left() { return share.left; }, set left(value) { share.left = value; }
          };
          this.idle.set(itemId, [...this.idle.get(itemId) ?? [], entry]);
        }
      }
    }
  }

  /** Takes up to `amount` per second and returns what there was. */
  take(itemId: string, amount: number, trail: readonly string[] = []): number {
    let got = this.draw(this.leaving, itemId, amount);
    got += this.draw(this.known, itemId, amount - got);
    if (!trail.includes(itemId)) {
      for (const idle of this.idle.get(itemId) ?? []) {
        if (amount - got <= LEAST) break;
        got += this.start(idle, Math.min(idle.left, (amount - got) / idle.gives), [...trail, itemId]) * idle.gives;
      }
    }
    const full = this.draw(this.assumed, itemId, amount - got);
    if (full > 0) this.isAssumed = true;
    got += full;
    // A train that feeds idle machines can come more often; a new block cannot draw from it.
    if (trail.length && got < amount - LEAST && this.endless.has(itemId)) {
      this.isAssumed = true;
      got = amount;
    }
    return got;
  }

  /** Runs idle machines at a share of their full speed, as far as their inputs allow. */
  private start(idle: Idle, share: number, trail: readonly string[]): number {
    const before = [this.leaving, this.known, this.assumed].map((amounts) => new Map(amounts)) as [Amounts, Amounts, Amounts];
    const left = [...this.idle.values()].flat().map((entry) => [entry, entry.left] as const);
    const wasAssumed = this.isAssumed;
    const feed = (at: number) => Math.min(1, ...idle.takes.filter(({ ratePerSecond }) => ratePerSecond > LEAST)
      .map(({ itemId, ratePerSecond }) => this.take(itemId, ratePerSecond * at, trail) / (ratePerSecond * at)));
    const fed = share > 0 ? feed(share) : 0;
    if (fed < 1 - SHARE) {
      [this.leaving, this.known, this.assumed] = before;
      for (const [entry, was] of left) entry.left = was;
      this.isAssumed = wasAssumed;
      if (fed * share * idle.gives <= LEAST) return 0;
      feed(fed * share);
    }
    const ran = fed < 1 - SHARE ? fed * share : share;
    idle.left -= ran;
    return ran;
  }

  private draw(from: Amounts, itemId: string, amount: number): number {
    const got = Math.min(from.get(itemId) ?? 0, Math.max(0, amount));
    if (got > 0) from.set(itemId, from.get(itemId)! - got);
    return got;
  }
}

/**
 * What a site is short of: blocks placed beside the base ask for what they take, and the base answers with what leaves it,
 * with machines that stand idle and with inputs it does not use up. An estimate by items: whether belts can bring it there
 * is a matter of connecting the blocks.
 */
export function siteNeeds(parts: readonly SitePart[]): SiteNeeds {
  const read = parts.map((part) => ({ part, ...demandsOf(part) }));
  const spare = new Spare(read);
  const unreached: BaseAmount[] = [];
  const outside: Amounts = new Map();
  const needs = new Map<string, { needed: number; covered: number; isAssumed: boolean; askedBy: Array<{ partId: string; ratePerSecond: number }> }>();
  const ask = (itemId: string, partId: string, amount: number, covered: number, isAssumed: boolean) => {
    const entry = needs.get(itemId) ?? { needed: 0, covered: 0, isAssumed: false, askedBy: [] };
    entry.needed += amount;
    entry.covered += covered;
    entry.isAssumed ||= isAssumed;
    entry.askedBy.push({ partId, ratePerSecond: round(amount) });
    needs.set(itemId, entry);
  };
  const inOrder = (amounts: Amounts) => [...amounts].filter(([, amount]) => amount > LEAST).sort(([a], [b]) => (a < b ? -1 : 1));
  for (const { part: { id, isBase }, lacking } of read) {
    // A generated block was checked for this when it was made.
    if (!isBase) continue;
    for (const [itemId, amount] of inOrder(lacking)) {
      const has = spare.take(itemId, amount);
      if (has > LEAST) unreached.push({ itemId, ratePerSecond: round(has) });
      if (amount - has > LEAST) ask(itemId, id, amount - has, 0, false);
    }
  }
  for (const { part: { id, isBase }, outside: taken } of read) {
    if (isBase) {
      for (const [itemId, amount] of inOrder(taken)) add(outside, itemId, amount);
      continue;
    }
    for (const [itemId, amount] of inOrder(taken)) {
      spare.isAssumed = false;
      const covered = spare.take(itemId, amount);
      ask(itemId, id, amount, covered, spare.isAssumed);
    }
  }
  return {
    needs: [...needs].map(([itemId, { needed, covered: found, isAssumed, askedBy }]): SiteNeed => {
      // Half a machine more than planned is not a source.
      const covered = found > needed * SHARE ? found : 0;
      const missing = needed - covered;
      return {
        itemId, needed: round(needed), covered: round(covered), missing: missing > Math.max(LEAST, needed * SHARE) ? round(missing) : 0, isAssumed, askedBy
      };
    }).sort((a, b) => b.missing - a.missing || b.needed - a.needed || (a.itemId < b.itemId ? -1 : 1)),
    unreached,
    outside: [...outside].map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond: round(ratePerSecond) })).sort((a, b) => b.ratePerSecond - a.ratePerSecond || (a.itemId < b.itemId ? -1 : 1)),
    unclear: parts.flatMap(({ id, reading: { inputs } }) => {
      const count = inputs.filter(({ status }) => status === 'ask').length;
      return count ? [{ partId: id, count }] : [];
    })
  };
}

const round = (value: number) => Math.round(value * 1000) / 1000;

export interface SitePower {
  /** Everything works at once. */
  readonly needsMW: number;
  /** Generators at full output, solar panels at their average over a day. */
  readonly givesMW: number;
}

/** Electricity of a blueprint; buildings the game data do not know are left out. */
export function sitePower({ spatial }: SiteLayout, catalog: IGameDataCatalog): SitePower {
  const known = new Map<string, boolean>();
  const isKnown = ({ prototypeId }: PlacedEntity) => {
    let found = known.get(prototypeId);
    if (found === undefined) {
      try {
        catalog.getEntity(prototypeId);
        found = true;
      } catch {
        found = false;
      }
      known.set(prototypeId, found);
    }
    return found;
  };
  const entities = spatial.entities.filter(isKnown);
  let givesKW = 0;
  for (const { prototypeId } of entities) {
    const { powerSource } = catalog.getEntity(prototypeId);
    if (powerSource?.kind === 'fluid-generator') givesKW += powerSource.maxOutputKW;
    else if (powerSource?.kind === 'solar') givesKW += powerSource.averageKW;
  }
  return { needsMW: computeBlueprintMetrics({ ...spatial, entities }, catalog).peakPowerMW, givesMW: givesKW / 1000 };
}
