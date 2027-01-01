import { BlueprintCodec, buildMall, ConstrainedCatalog, ConstraintScope, createMallValidation, ResearchLockedEntityRule, ResearchState } from '@fbs/engine';
import type { Mall, MallItem, MallRefusal, MallRequest as EngineRequest } from '@fbs/engine';
import type { BeltTier, IGameDataCatalog } from '@fbs/ir';
import { automaticMachines, catalogMachineGroups } from '../../catalog/constraintChoices';
import { availableBeltTiers } from '../../catalog/gameCatalog';
import type { FactoryKindEngine, KindFact, KindIssue, KindResult, KindRunOptions } from '../contract';
import { failureFromError, uniqueIssues, validationFailure } from '../kindResults';
import { isCount, isId, isRecord, optionalEntityId } from '../requestFields';
import { mallItemIds, mallPresets, mallPrototypeFields, presetItems } from './choices';
import type { MallPrototypeField } from './choices';

/**
 * Request of the "Mall" kind: items with a chest limit in stacks, and what the mall is built of. Base game only. Without
 * `machineId` and the prototype fields the site chooses by the research level.
 */
export interface MallRequest extends Partial<Record<MallPrototypeField, string>> {
  /** In the order of the site's list. */
  readonly items: readonly MallItem[];
  readonly beltTier: BeltTier;
  /** Most trunks of four materials; items that do not fit on them are left out. */
  readonly trunks: number;
  /** Science packs the player produces; without the field everything is researched (the site's `ResearchLevel` model). */
  readonly sciencePacks?: readonly string[];
  readonly machineId?: string;
}

export const MALL_SCHEMA = 1;
/** Limits of form and link fields. */
export const mallLimits = { stacks: 48, trunks: 6 } as const;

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

/** The engine request: the same for the form, which asks it for refusals, and for the worker. */
export function engineRequest({ items, beltTier, trunks, sciencePacks, machineId, inserterId, chestId, poleId }: MallRequest, catalog: IGameDataCatalog): EngineRequest {
  const automatic = automaticChoice({ items, ...(sciencePacks && { sciencePacks }) }, catalog);
  return {
    items, beltTier, trunks, ...(sciencePacks && { sciencePacks }), machineId: machineId ?? automatic.machineId,
    inserterId: inserterId ?? automatic.inserterId, chestId: chestId ?? automatic.chestId, ...(poleId !== undefined && { poleId })
  };
}

function defaultRequest(catalog: IGameDataCatalog): MallRequest {
  const [preset] = mallPresets;
  return { items: presetItems(preset!), beltTier: availableBeltTiers(catalog)[0] ?? 'yellow', trunks: preset!.trunks };
}

const round = (value: number, digits = 3) => Number(value.toFixed(digits));
const minutes = (seconds: number) => round(seconds / 60, 1);

/** An item left out of the mall, with the reason by code and the names that stand in the way. */
const refusalIssue = ({ itemId, code, items }: MallRefusal): KindIssue => ({
  code, severity: 'warning', message: `${itemId} is left out: ${code}${items.length ? ` (${items.join(', ')})` : ''}`, params: { item: itemId, items: items.join(', ') }
});

function factsOf(mall: Mall): KindFact[] {
  const { blueprint, stock, supplies, machineCount, helperCount, powerKW, fullAfterSeconds } = mall;
  // A material may come to several trunks: what to bring is one number, and every port is a line of its own.
  const needs = new Map<string, { rate: number; total: number }>();
  for (const { itemId, ratePerSecond, total } of supplies) {
    const known = needs.get(itemId) ?? { rate: 0, total: 0 };
    needs.set(itemId, { rate: known.rate + ratePerSecond, total: known.total + total });
  }
  return [
    { key: 'fact.feed', value: '' },
    ...supplies.map(({ itemId, ty }): KindFact => ({ key: 'fact.port', value: ty + 1, params: { item: itemId } })),
    { key: 'fact.connect', value: '' },
    { key: 'fact.size', value: `${blueprint.width}×${blueprint.height}` },
    { key: 'fact.entities', value: blueprint.entities.length },
    { key: 'fact.machines', value: machineCount },
    ...(helperCount ? [{ key: 'fact.helpers', value: helperCount }] : []),
    { key: 'fact.powerMW', value: round(powerKW / 1000) },
    { key: 'fact.full', value: minutes(fullAfterSeconds) },
    ...[...needs].map(([item, { rate }]): KindFact => ({ key: 'fact.bring', value: round(rate), params: { item }, flow: 'bring' })),
    ...[...needs].map(([item, { total }]): KindFact => ({ key: 'fact.total', value: total, params: { item } })),
    { key: 'fact.order', value: '' },
    ...stock.map(({ itemId, count, fullAfterSeconds: seconds }, index): KindFact =>
      ({ key: 'fact.stock', value: minutes(seconds), params: { item: itemId, count, order: index + 1 } }))
  ];
}

async function run(request: MallRequest, catalog: IGameDataCatalog, { signal, onProgress }: KindRunOptions = {}): Promise<KindResult> {
  try {
    signal?.throwIfAborted();
    if (!request.items.length) return { kind: 'failure', issues: [{ code: mallListEmpty, severity: 'error', message: 'No item is chosen' }] };
    const mall = buildMall(engineRequest(request, catalog), catalog);
    const { blueprint } = mall;
    onProgress?.(0.5);
    const researched = request.sciencePacks && new ConstrainedCatalog(catalog, new ConstraintScope(catalog, { sciencePacks: request.sciencePacks }));
    const checked = [
      ...createMallValidation({ items: mall.stock.map(({ itemId, stacks }) => ({ itemId, stacks })) }).run(blueprint, catalog),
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
      issues: [...uniqueIssues([...mall.issues, ...checked]), ...mall.refused.map(refusalIssue)], facts: factsOf(mall)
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
  t: number;
  p?: string[];
  m?: string;
  a?: string;
  c?: string;
  e?: string;
}

const prototypeKeys: Readonly<Record<MallPrototypeField, 'a' | 'c' | 'e'>> = { inserterId: 'a', chestId: 'c', poleId: 'e' };

function encode(request: MallRequest): MallRecord {
  const record: MallRecord = {
    i: request.items.map(({ itemId, stacks }) => (stacks === 1 ? itemId : [itemId, stacks])), b: request.beltTier, t: request.trunks,
    ...(request.sciencePacks && { p: [...request.sciencePacks] }), ...(request.machineId !== undefined && { m: request.machineId })
  };
  for (const field of mallPrototypeFields) if (request[field] !== undefined) record[prototypeKeys[field]] = request[field];
  return record;
}

function decodeItem(value: unknown): MallItem | undefined {
  const [itemId, stacks] = Array.isArray(value) ? value as unknown[] : [value, 1];
  if (!isId(itemId) || !mallItemIds.includes(itemId) || !isCount(stacks, mallLimits.stacks) || stacks < 1) return undefined;
  return { itemId, stacks };
}

function decode(value: unknown, schema: number, catalog: IGameDataCatalog): MallRequest | undefined {
  if (schema !== MALL_SCHEMA || !isRecord(value) || !Array.isArray(value.i)) return undefined;
  const items = value.i.flatMap((entry) => decodeItem(entry) ?? []);
  if (items.length !== value.i.length || new Set(items.map(({ itemId }) => itemId)).size !== items.length) return undefined;
  if (!availableBeltTiers(catalog).includes(value.b as BeltTier) || !isCount(value.t, mallLimits.trunks) || value.t < 1) return undefined;
  if (value.p !== undefined && !(Array.isArray(value.p) && value.p.every(isId))) return undefined;
  if (value.m !== undefined && !mallMachines.includes(value.m as string)) return undefined;
  const ids: Partial<Record<MallPrototypeField, string>> = {};
  for (const field of mallPrototypeFields) {
    const id = optionalEntityId(catalog, value[prototypeKeys[field]]);
    if (id === undefined) return undefined;
    if (id !== null) ids[field] = id;
  }
  return {
    items, beltTier: value.b as BeltTier, trunks: value.t,
    ...(value.p !== undefined && { sciencePacks: value.p as string[] }), ...(value.m !== undefined && { machineId: value.m as string }), ...ids
  };
}

export const mallKind: FactoryKindEngine<MallRequest> = { id: 'mall', schema: MALL_SCHEMA, defaultRequest, encode, decode, run };
