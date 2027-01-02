import {
  BlueprintCodec, buildMall, buildRobotMall, ConstrainedCatalog, ConstraintScope, createMallValidation, createRobotMallValidation, isMallMachine, mostMakers, ResearchLockedEntityRule,
  ResearchState
} from '@fbs/engine';
import type { Mall, MallItem, MallMaker, MallRefusal, MallRequest as BeltMallRequest, MallStock, MallSupply, RobotMall, RobotMallRequest } from '@fbs/engine';
import type { BeltTier, IGameDataCatalog, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { automaticMachines, catalogMachineGroups } from '../../catalog/constraintChoices';
import { availableBeltTiers } from '../../catalog/gameCatalog';
import type { FactoryKindEngine, KindFact, KindIssue, KindResult, KindRunOptions } from '../contract';
import { failureFromError, uniqueIssues, validationFailure } from '../kindResults';
import { isCount, isId, isRecord, optionalEntityId } from '../requestFields';
import { makeFirst, mallPresets, mallPrototypeFields, presetItems } from './choices';
import type { MallPrototypeField } from './choices';

/**
 * Request of the "Mall" kind: items with a chest limit in stacks, in the order in which they get their materials, and what
 * the mall is built of. Without `machineId` and the prototype fields the site chooses by the research level.
 */
export interface MallRequest extends Partial<Record<MallPrototypeField, string>> {
  readonly items: readonly MallItem[];
  /** Materials come by robots; without the field, by belts. */
  readonly delivery?: 'robots';
  /** Space Age data; without the field, the base game. */
  readonly gameData?: 'space-age';
  readonly beltTier: BeltTier;
  /** Materials the mall makes for itself. */
  readonly make: readonly MallMaker[];
  /** Buildings the player brings ready, although a neighbouring machine could make them for the others. */
  readonly bring?: readonly string[];
  /** Most machines in a row; without the field, the engine's. */
  readonly rowLength?: number;
  /** Most trunks with chests; items that do not fit on them are left out. Only old links have it. */
  readonly trunks?: number;
  /** Science packs the player produces; without the field everything is researched (the site's `ResearchLevel` model). */
  readonly sciencePacks?: readonly string[];
  readonly machineId?: string;
  /** Robots: roboports stand in the mall. */
  readonly roboports?: true;
  /** Robots: what is in the chests of the player is not for the machines. */
  readonly keepStock?: true;
  /** Robots: a requester chest holds ingredients for this many seconds; without the field, the engine's. */
  readonly requestSeconds?: number;
}

/** 2: materials made in the mall, free order, any item, robots and Space Age. Links of 1 bring every material. */
export const MALL_SCHEMA = 2;
/** Limits of form and link fields. */
export const mallLimits = { items: 160, stacks: 48, trunks: 6, makers: mostMakers, rowLength: 40, requestSeconds: 600 } as const;

const assemblerRole = 'assembler';
export const mallMachines: readonly string[] = catalogMachineGroups.find(({ role }) => role === assemblerRole)?.machines ?? [];

/** Nothing is chosen at all: another reason than `MALL_EMPTY`, where nothing of the chosen can be made. */
export const mallListEmpty = 'MALL_LIST_EMPTY';

/** What players put into a mall, the smaller one first. */
const automaticChests = ['iron-chest', 'steel-chest'] as const;

/** The machine, arm and chest for a request without them: what the player has researched and players put into a mall. */
export function automaticChoice(
  { items, sciencePacks }: Pick<MallRequest, 'items' | 'sciencePacks'>, catalog: IGameDataCatalog
): { machineId: string; inserterId: string; chestId: string } {
  const research = new ResearchState(catalog, sciencePacks);
  const most = Math.max(0, ...items.map(({ stacks }) => stacks));
  return {
    machineId: automaticMachines(sciencePacks)[assemblerRole]!,
    inserterId: research.entityGap('fast-inserter') ? 'inserter' : 'fast-inserter',
    chestId: automaticChests.find((id) => catalog.getEntity(id).container!.inventorySize >= most && !research.entityGap(id)) ?? automaticChests[0]
  };
}

/** The chest the player chose, if the mall uses it: robots do not reach an ordinary one, and a stock that is kept has its own. */
export function ownChest({ chestId, delivery, keepStock }: MallRequest, catalog: IGameDataCatalog): string | undefined {
  if (chestId === undefined || delivery !== 'robots') return chestId;
  return keepStock || catalog.getEntity(chestId).container?.logisticMode === undefined ? undefined : chestId;
}

/** The largest chest limit that this mall can have. */
export function mostStacks(request: MallRequest, catalog: IGameDataCatalog): number {
  const research = new ResearchState(catalog, request.sciencePacks);
  const own = ownChest(request, catalog);
  const chests = own !== undefined ? [own] : request.delivery === 'robots' ? [] : automaticChests.filter((id, index) => !index || !research.entityGap(id));
  return Math.min(mallLimits.stacks, chests.length ? Math.max(...chests.map((id) => catalog.getEntity(id).container!.inventorySize)) : mallLimits.stacks);
}

/** The engine request: the same for the form, which asks it for refusals, and for the worker. */
export function engineRequest(request: MallRequest, catalog: IGameDataCatalog): BeltMallRequest {
  const { items, beltTier, trunks, make, bring, rowLength, sciencePacks, machineId, inserterId, chestId, poleId } = request;
  const automatic = automaticChoice(request, catalog);
  return {
    items, beltTier, make, ...(bring && { bring }), ...(rowLength !== undefined && { rowLength }), ...(trunks !== undefined && { trunks }),
    ...(sciencePacks && { sciencePacks }), machineId: machineId ?? automatic.machineId,
    inserterId: inserterId ?? automatic.inserterId, chestId: chestId ?? automatic.chestId, ...(poleId !== undefined && { poleId })
  };
}

/** The same for a mall on robots. Its chests are the engine's choice: an ordinary one would be out of reach of the robots. */
export function robotRequest(request: MallRequest, catalog: IGameDataCatalog): RobotMallRequest {
  const { beltTier: _belt, trunks: _trunks, chestId: _chest, ...shared } = engineRequest(request, catalog);
  const { roboports, keepStock, requestSeconds, sciencePacks } = request;
  const chestId = ownChest(request, catalog);
  const research = new ResearchState(catalog, sciencePacks);
  // Research makes robots faster and lets them carry more.
  const researched = (catalog.listTechnologies?.() ?? []).map(({ id }) => id).filter((id) => research.isTechnologyAvailable(id));
  return {
    ...shared, researched, ...(chestId !== undefined && { chestId }), ...(roboports && { roboports }), ...(keepStock && { keepStock }), ...(requestSeconds !== undefined && { requestSeconds })
  };
}

function defaultRequest(catalog: IGameDataCatalog): MallRequest {
  return { items: presetItems(mallPresets[0]!), beltTier: availableBeltTiers(catalog)[0] ?? 'yellow', make: makeFirst.map((itemId) => ({ itemId })) };
}

const round = (value: number, digits = 3) => Number(value.toFixed(digits));
const minutes = (seconds: number) => round(seconds / 60, 1);

/** An item left out of the mall, with the reason by code and the names that stand in the way. */
const refusalIssue = ({ itemId, code, items }: MallRefusal): KindIssue => ({
  code, severity: 'warning', message: `${itemId} is left out: ${code}${items.length ? ` (${items.join(', ')})` : ''}`, params: { item: itemId, items: items.join(', ') }
});

interface Needs {
  readonly rate?: number;
  readonly total: number;
}

/** What to bring is one number for a material, however many pipes carry it. */
function needsOf(supplies: readonly MallSupply[]): Map<string, { rate: number; total: number }> {
  const needs = new Map<string, { rate: number; total: number }>();
  for (const { itemId, ratePerSecond, total } of supplies) {
    const known = needs.get(itemId) ?? { rate: 0, total: 0 };
    needs.set(itemId, { rate: known.rate + ratePerSecond, total: known.total + total });
  }
  return needs;
}

function factsOf(
  { blueprint, machineCount, helperCount, powerKW, fullAfterSeconds }: Pick<Mall, 'blueprint' | 'machineCount' | 'helperCount' | 'powerKW' | 'fullAfterSeconds'>,
  start: readonly KindFact[], made: ReadonlyArray<{ itemId: string; machines: number }>, needs: ReadonlyMap<string, Needs>, stock: readonly MallStock[]
): KindFact[] {
  return [
    ...start,
    { key: 'fact.size', value: `${blueprint.width}×${blueprint.height}` },
    { key: 'fact.entities', value: blueprint.entities.length },
    { key: 'fact.machines', value: machineCount },
    ...(helperCount ? [{ key: 'fact.helpers', value: helperCount }] : []),
    ...made.map(({ itemId, machines }): KindFact => ({ key: 'fact.made', value: machines, params: { item: itemId } })),
    { key: 'fact.powerMW', value: round(powerKW / 1000) },
    { key: 'fact.full', value: minutes(fullAfterSeconds) },
    ...[...needs].flatMap(([item, { rate }]): KindFact[] => (rate === undefined ? [] : [{ key: 'fact.bring', value: round(rate), params: { item }, flow: 'bring' }])),
    ...[...needs].map(([item, { total }]): KindFact => ({ key: 'fact.total', value: total, params: { item } })),
    { key: 'fact.order', value: '' },
    ...stock.map(({ itemId, count, fullAfterSeconds: seconds }, index): KindFact =>
      ({ key: 'fact.stock', value: minutes(seconds), params: { item: itemId, count, order: index + 1 } }))
  ];
}

const connect: KindFact = { key: 'fact.connect', value: '' };
const pipeFacts = (pipes: readonly MallSupply[]) => pipes.map(({ itemId, offset }): KindFact => ({ key: 'fact.pipe', value: offset + 1, params: { item: itemId } }));

const beltFacts = (mall: Mall): KindFact[] => factsOf(mall, [
  { key: 'fact.feed', value: '' },
  ...mall.supplies.filter(({ isFluid }) => !isFluid).map(({ itemId, offset }): KindFact => ({ key: 'fact.port', value: offset + 1, params: { item: itemId } })),
  ...pipeFacts(mall.supplies.filter(({ isFluid }) => isFluid)), connect
], mall.made, needsOf(mall.supplies), mall.stock);

const robotFacts = (mall: RobotMall): KindFact[] => factsOf(mall, [
  { key: 'fact.network', value: '' },
  ...mall.needs.map(({ itemId, held }): KindFact => ({ key: 'fact.held', value: held, params: { item: itemId } })),
  ...pipeFacts(mall.pipes), connect,
  { key: 'fact.robots', value: mall.robots }, { key: 'fact.roboports', value: mall.roboportsNeeded ?? mall.roboportCount }
], mall.made, new Map([...mall.needs.map(({ itemId, total }): [string, Needs] => [itemId, { total }]), ...needsOf(mall.pipes)]), mall.stock);

/** The mall of a request with its facts, before anything is checked. */
function build(request: MallRequest, catalog: IGameDataCatalog): { mall: Mall | RobotMall; issues: KindIssue[]; facts: KindFact[]; check: (items: readonly MallItem[]) => ValidationIssue[] } {
  if (request.delivery === 'robots') {
    const mall = buildRobotMall(robotRequest(request, catalog), catalog);
    const params = { robots: mall.robots, roboports: mall.roboportsNeeded ?? mall.roboportCount };
    return { mall, issues: mall.issues.map((issue) => ({ ...issue, params })), facts: robotFacts(mall), check: (items) => createRobotMallValidation({ items }).run(mall.blueprint, catalog) };
  }
  const mall = buildMall(engineRequest(request, catalog), catalog);
  return { mall, issues: mall.issues, facts: beltFacts(mall), check: (items) => createMallValidation({ items }).run(mall.blueprint, catalog) };
}

async function run(request: MallRequest, catalog: IGameDataCatalog, { signal, onProgress }: KindRunOptions = {}): Promise<KindResult> {
  try {
    signal?.throwIfAborted();
    if (!request.items.length) return { kind: 'failure', issues: [{ code: mallListEmpty, severity: 'error', message: 'No item is chosen' }] };
    const { mall, issues, facts, check } = build(request, catalog);
    const blueprint: SpatialBlueprintIR & typeof mall.blueprint = mall.blueprint;
    onProgress?.(0.5);
    const researched = request.sciencePacks && new ConstrainedCatalog(catalog, new ConstraintScope(catalog, { sciencePacks: request.sciencePacks }));
    const checked = [
      ...check(mall.stock.map(({ itemId, stacks }) => ({ itemId, stacks }))),
      // A machine, belt or pole the player chose but has not researched yet: a warning, as in the belt kind.
      ...(researched ? new ResearchLockedEntityRule().validate(blueprint, researched) : [])
    ];
    const failed = validationFailure(checked);
    if (failed) return failed;
    signal?.throwIfAborted();
    const blueprintString = new BlueprintCodec().encode(blueprint, catalog);
    onProgress?.(1);
    return {
      kind: 'success', blueprintString, pages: [{ label: blueprint.label, spatial: blueprint }],
      // What the numbers are worth comes first: the list of refusals can be long.
      issues: [...uniqueIssues([...issues, ...checked]), ...mall.refused.map(refusalIssue)], facts
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return failureFromError(error);
  }
}

/** Short keys of the link record. */
interface MallRecord {
  /** An item with one stack is its ID alone. */
  i: Array<string | [string, number]>;
  b: BeltTier;
  t?: number;
  /** Made in the mall: the ID alone, or with the number of machines. */
  k?: Array<string | [string, number]>;
  r?: string[];
  l?: number;
  d?: 'robots';
  g?: 'space-age';
  /** Roboports in the mall, and stock that is not for the machines. */
  o?: 1;
  n?: 1;
  q?: number;
  p?: string[];
  m?: string;
  a?: string;
  c?: string;
  e?: string;
}

const prototypeKeys: Readonly<Record<MallPrototypeField, 'a' | 'c' | 'e'>> = { inserterId: 'a', chestId: 'c', poleId: 'e' };

function encode(request: MallRequest): MallRecord {
  const { items, beltTier, trunks, make, bring, rowLength, delivery, gameData, roboports, keepStock, requestSeconds, sciencePacks, machineId } = request;
  const record: MallRecord = {
    i: items.map(({ itemId, stacks }) => (stacks === 1 ? itemId : [itemId, stacks])), b: beltTier, ...(trunks !== undefined && { t: trunks }),
    ...(make.length && { k: make.map(({ itemId, machines }) => (machines === undefined ? itemId : [itemId, machines])) }), ...(bring?.length && { r: [...bring] }),
    ...(rowLength !== undefined && { l: rowLength }), ...(delivery && { d: delivery }), ...(gameData && { g: gameData }), ...(roboports && { o: 1 }),
    ...(keepStock && { n: 1 }), ...(requestSeconds !== undefined && { q: requestSeconds }),
    ...(sciencePacks && { p: [...sciencePacks] }), ...(machineId !== undefined && { m: machineId })
  };
  for (const field of mallPrototypeFields) if (request[field] !== undefined) record[prototypeKeys[field]] = request[field];
  return record;
}

const isListOf = <T>(value: unknown, test: (entry: unknown) => entry is T): value is T[] => Array.isArray(value) && value.every(test);
const isWithin = (value: unknown, most: number): value is number => isCount(value, most) && value >= 1;

function decode(value: unknown, schema: number, catalog: IGameDataCatalog): MallRequest | undefined {
  if (schema < 1 || schema > MALL_SCHEMA || !isRecord(value) || !Array.isArray(value.i) || value.i.length > mallLimits.items) return undefined;
  // The first version knew nothing of the later fields.
  const later: Record<string, unknown> = schema < 2 ? {} : value;
  const isMade = (id: unknown): id is string => isId(id) && catalog.getRecipesProducing(id).some(({ results }) => results.some(({ itemId, isFluid }) => itemId === id && !isFluid));
  const pairs = (entries: unknown[], most: number) => entries.map((entry) => (Array.isArray(entry) ? entry as unknown[] : [entry]))
    .map(([id, count]) => (isMade(id) && (count === undefined || isWithin(count, most)) ? { id, count } : undefined));
  const items = pairs(value.i, mallLimits.stacks);
  const make = pairs(Array.isArray(later.k) ? later.k.slice(0, mallLimits.items) : [], mallLimits.makers);
  for (const list of [items, make]) if (list.includes(undefined) || new Set(list.map((entry) => entry?.id)).size !== list.length) return undefined;
  if (!availableBeltTiers(catalog).includes(value.b as BeltTier)) return undefined;
  if (value.t === undefined ? schema < 2 : !isWithin(value.t, mallLimits.trunks)) return undefined;
  if (later.k !== undefined && !Array.isArray(later.k)) return undefined;
  if (later.r !== undefined && !isListOf(later.r, isMade)) return undefined;
  if (later.l !== undefined && !isWithin(later.l, mallLimits.rowLength)) return undefined;
  if (later.q !== undefined && !isWithin(later.q, mallLimits.requestSeconds)) return undefined;
  if (![undefined, 'robots'].includes(later.d as undefined) || ![undefined, 'space-age'].includes(later.g as undefined)) return undefined;
  if (![undefined, 1].includes(later.o as undefined) || ![undefined, 1].includes(later.n as undefined)) return undefined;
  if (value.p !== undefined && !(Array.isArray(value.p) && value.p.every(isId))) return undefined;
  if (value.m !== undefined && !(later.g === undefined ? mallMachines.includes(value.m as string) : isId(value.m) && isMallMachine(catalog, value.m))) return undefined;
  const ids: Partial<Record<MallPrototypeField, string>> = {};
  for (const field of mallPrototypeFields) {
    const id = optionalEntityId(catalog, value[prototypeKeys[field]]);
    if (id === undefined) return undefined;
    if (id !== null) ids[field] = id;
  }
  return {
    items: items.map((entry) => ({ itemId: entry!.id, stacks: entry!.count ?? 1 })), beltTier: value.b as BeltTier,
    make: make.map((entry) => ({ itemId: entry!.id, ...(entry!.count !== undefined && { machines: entry!.count }) })),
    ...(value.t !== undefined && { trunks: value.t as number }), ...(later.r !== undefined && { bring: later.r as string[] }),
    ...(later.l !== undefined && { rowLength: later.l as number }), ...(later.d !== undefined && { delivery: 'robots' as const }),
    ...(later.g !== undefined && { gameData: 'space-age' as const }), ...(later.o !== undefined && { roboports: true as const }),
    ...(later.n !== undefined && { keepStock: true as const }), ...(later.q !== undefined && { requestSeconds: later.q as number }),
    ...(value.p !== undefined && { sciencePacks: value.p as string[] }), ...(value.m !== undefined && { machineId: value.m as string }), ...ids
  };
}

export const mallKind: FactoryKindEngine<MallRequest> = {
  id: 'mall', schema: MALL_SCHEMA, defaultRequest, encode, decode, run,
  gameData: ({ gameData }) => gameData ?? 'base',
  recordGameData: (value, schema) => (schema >= 2 && isRecord(value) && value.g === 'space-age' ? 'space-age' : 'base')
};
