import { BLOCK_SHAPES, CROSSING_KINDS, type BlockShape, type CrossingKind } from '@fbs/engine';
import type { BeltTier, IGameDataCatalog } from '@fbs/ir';
import { isRecord } from '../requestFields';
import { controlRequest, defaultTargetsRequest, findRailPreset } from './presets';

/** A network workshop: one block making one product; `inputs` arrive by train. */
export interface RailWorkshop {
  /** Workshop name in stop names (`Workshop <id> …`). Non-empty and unique. */
  readonly id: string;
  readonly itemId: string;
  readonly ratePerSecond: number;
  readonly inputs: readonly string[];
}

/** What the player wants to get: `planAndBuild` computes workshops for this. */
export interface RailTarget {
  readonly itemId: string;
  readonly ratePerSecond: number;
  /** Unit of the form field; does not affect the plan. Without the field, per second. */
  readonly unit?: 'minute';
}

/** Request of the `rail` kind: a plain JSON structure for the Worker and link. */
export interface RailRequest {
  /** "Only what is needed" mode: with targets the planner computes the workshops and `workshops` is empty. Without the field, hand-made workshops. */
  readonly targets?: readonly RailTarget[];
  readonly workshops: readonly RailWorkshop[];
  /** One belt for all workshops: the field's stations have the same tier. */
  readonly beltTier: BeltTier;
  /** ID from `railPresets`. */
  readonly preset: string;
  /** Kind of roads and junctions. Without the field, compact; `overpass` needs Space Age data, and the field is then on Nauvis. */
  readonly crossing?: Exclude<CrossingKind, 'compact'>;
  /** City block shape. Without the field, dense: the generator picks the size. Not together with `blockSize`. */
  readonly shape?: Exclude<BlockShape, 'dense'>;
  /** Custom block size in tiles, from road axis to road axis. */
  readonly blockSize?: RailBlockSize;
  /** Finish of the ready field. Without the field, only what is needed to work. */
  readonly finish?: RailFinish;
}

/** `lights` — lamps next to big poles, `paved` — also concrete under the tracks. */
export type RailFinish = 'lights' | 'paved' | 'avenue' | 'industrial' | 'solar' | 'solar-paved';
export const railFinishes: readonly RailFinish[] = ['lights', 'paved', 'avenue', 'industrial', 'solar', 'solar-paved'];

export interface RailBlockSize { readonly width: number; readonly height: number }

/** 1 — only workshops `{w, b, p}`; 2 — also targets `{t, b, p}`; 3 — also junction kind `x`, shape `f` or custom block size `s` and finish `d`. */
export const railSchema = 3;
/** Limits of a record from a link: protection against oversized requests, not a generator limit. */
export const maxWorkshops = 32;
export const maxTargets = 32;
export const maxInputs = 16;
export const maxNameLength = 40;
/** Block size limits in the form; the engine rejects a size smaller than needed with the smallest suitable one. */
export const minBlockSide = 50;
export const maxBlockSide = 300;

/** The rail grid has a two-tile step, so a block side is even. */
export function isBlockSide(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value % 2 === 0 && value >= minBlockSide && value <= maxBlockSide;
}

const beltCandidates: readonly BeltTier[] = ['yellow', 'red', 'blue', 'turbo'];

export function railBeltTiers(catalog: Pick<IGameDataCatalog, 'getBeltThroughput'>): BeltTier[] {
  return beltCandidates.filter((tier) => {
    try {
      return catalog.getBeltThroughput(tier) > 0;
    } catch {
      return false;
    }
  });
}

/** Default request of the kind: the "only what is needed" mode starts from it. */
export function targetsRailRequest(): RailRequest {
  const { targets, beltTier, preset } = defaultTargetsRequest;
  return { targets: targets.map((target) => ({ ...target })), workshops: [], beltTier, preset };
}

/** The stand's control book: the "hand-made workshops" mode starts from it. */
export function controlRailRequest(): RailRequest {
  return {
    workshops: controlRequest.workshops.map((workshop) => ({ ...workshop, inputs: [...workshop.inputs] })),
    beltTier: controlRequest.beltTier,
    preset: controlRequest.preset
  };
}

type EncodedWorkshop = [id: string, itemId: string, ratePerSecond: number, inputs: string[]];
type EncodedTarget = [itemId: string, ratePerSecond: number, unit?: 'm'];
type EncodedRequest = ({ w: EncodedWorkshop[] } | { t: EncodedTarget[] }) & { b: BeltTier; p: string; x?: string; f?: string; s?: [width: number, height: number]; d?: string };

export function encodeRailRequest({ targets, workshops, beltTier, preset, crossing, shape, blockSize, finish }: RailRequest): EncodedRequest {
  return {
    ...(targets
      ? { t: targets.map(({ itemId, ratePerSecond, unit }): EncodedTarget => (unit === 'minute' ? [itemId, ratePerSecond, 'm'] : [itemId, ratePerSecond])) }
      : { w: workshops.map(({ id, itemId, ratePerSecond, inputs }): EncodedWorkshop => [id, itemId, ratePerSecond, [...inputs]]) }),
    b: beltTier,
    p: preset,
    ...(crossing && { x: crossing }),
    ...(shape && { f: shape }),
    ...(blockSize && { s: [blockSize.width, blockSize.height] as [number, number] }),
    ...(finish && { d: finish })
  };
}

const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const isRate = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const itemIdLength = 200;

function decodeWorkshop(value: unknown): RailWorkshop | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const [id, itemId, ratePerSecond, inputs] = value as unknown[];
  if (!isText(id, maxNameLength) || !isText(itemId, itemIdLength) || !isRate(ratePerSecond)) return undefined;
  if (!Array.isArray(inputs) || inputs.length > maxInputs || !inputs.every((input) => isText(input, itemIdLength))) return undefined;
  return { id, itemId, ratePerSecond, inputs: inputs as string[] };
}

function decodeTarget(value: unknown): RailTarget | undefined {
  if (!Array.isArray(value) || value.length < 2 || value.length > 3) return undefined;
  const [itemId, ratePerSecond, unit] = value as unknown[];
  if (!isText(itemId, itemIdLength) || !isRate(ratePerSecond) || (value.length === 3 && unit !== 'm')) return undefined;
  return { itemId, ratePerSecond, ...(unit === 'm' && { unit: 'minute' as const }) };
}

/** A non-empty list of up to `max` entries, each parsed; otherwise `undefined`. */
function decodeList<T>(value: unknown, max: number, decode: (entry: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > max) return undefined;
  const list = value.map(decode);
  return list.every((entry) => entry !== undefined) ? list as T[] : undefined;
}

/** Parses an `encodeRailRequest` record of all schemas; `run` checks items so that the player sees a diagnostic, not an empty form. */
export function decodeRailRequest(value: unknown, schema: number, catalog: Pick<IGameDataCatalog, 'getBeltThroughput'>): RailRequest | undefined {
  if (!Number.isInteger(schema) || schema < 1 || schema > railSchema || !isRecord(value)) return undefined;
  const { t, w, b, p } = value;
  const { x, f, s, d } = schema < 3 ? {} as Record<string, unknown> : value;
  // The default value is not written, so it is not in the link either.
  const crossing = CROSSING_KINDS.find((kind) => kind === x && kind !== 'compact') as RailRequest['crossing'];
  const shape = BLOCK_SHAPES.find((name) => name === f && name !== 'dense') as RailRequest['shape'];
  const finish = railFinishes.find((name) => name === d);
  if ((x !== undefined && !crossing) || (f !== undefined && !shape) || (d !== undefined && !finish) || (shape && s !== undefined)) return undefined;
  if (s !== undefined && !(Array.isArray(s) && s.length === 2 && s.every(isBlockSide))) return undefined;
  if (typeof b !== 'string' || !railBeltTiers(catalog).includes(b as BeltTier)) return undefined;
  if (typeof p !== 'string' || !findRailPreset(p)) return undefined;
  const [width, height] = (s ?? []) as number[];
  const common = {
    beltTier: b as BeltTier, preset: p, ...(crossing && { crossing }), ...(shape && { shape }),
    ...(width !== undefined && height !== undefined && { blockSize: { width, height } }), ...(finish && { finish })
  };
  if (schema !== 1 && t !== undefined) {
    const targets = w === undefined ? decodeList(t, maxTargets, decodeTarget) : undefined;
    return targets && { targets, workshops: [], ...common };
  }
  const workshops = decodeList(w, maxWorkshops, decodeWorkshop);
  return workshops && { workshops, ...common };
}
