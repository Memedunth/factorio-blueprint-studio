import type { ComponentType } from 'react';
import type { KindMessages } from '../i18n/locale';
import type { IGameDataCatalog, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { GameDataId } from '../catalog/gameDataId';

/**
 * A factory kind on the site, other than the belt one (that goes through `ProductionIntent` and `BlueprintGenerator`).
 * Each kind is a separate folder `apps/web/src/kinds/<id>/` with two halves: `engine.ts` (no React or DOM, runs in a Web
 * Worker) and `ui.tsx` (form and texts, main thread). The registry and the shared interface only plug them in, so kinds do
 * not edit the site's shared files.
 */
export type FactoryKindId = 'mall' | 'balancer' | 'mining' | 'power' | 'robots' | 'rail' | 'ship';

export const factoryKindIds: readonly FactoryKindId[] = ['mall', 'balancer', 'mining', 'power', 'robots', 'rail', 'ship'];

/**
 * A number or name for the result summary; `key` is a key in `FactoryKindUi.messages`. The key's text is the label of
 * `value`. If the text itself contains the value (`{value}` in the template or a substitution equal to `value`), it is
 * shown as a whole sentence without a separate value.
 */
export interface KindFact {
  readonly key: string;
  readonly value: string | number;
  /** Substitutions of the text template, if `value` alone is not enough. */
  readonly params?: Readonly<Record<string, string | number>>;
  /** A rate per second of `params.item` that the player brings or gets: it also stands in the bar under the blueprint. */
  readonly flow?: 'bring' | 'get';
}

/** Pages to show: the first is the main blueprint, the rest are book pages (e.g. trains). */
export interface KindPage {
  /** Its name in the game, in English. */
  readonly label: string;
  readonly spatial: SpatialBlueprintIR;
  /** The item or fluid that the train of this page carries. */
  readonly cargo?: string;
}

/** A part of the factory that the player places separately (a city block). */
export interface KindPart extends KindPage {
  /** What the workshops of the part make; empty means it holds only external stops or roads. */
  readonly products: readonly string[];
  readonly hasStops: boolean;
}

export interface KindSuccess {
  readonly kind: 'success';
  /**
   * The same factory in parts: a book with each part separately and the other pages (trains). The site shows them first, and
   * `pages` and `blueprintString` are the factory composed into one blueprint. Without the field the kind has no parts.
   */
  readonly parts?: { readonly blueprintString: string; readonly pages: readonly KindPart[] };
  /** The string the player pastes into the game: a blueprint or a book. */
  readonly blueprintString: string;
  readonly pages: readonly KindPage[];
  /** Warnings left after validation; there are no errors here. */
  readonly issues: readonly ValidationIssue[];
  readonly facts: readonly KindFact[];
}

/** A diagnostic with substitutions for the `issue.<CODE>` text. */
export interface KindIssue extends ValidationIssue {
  readonly params?: Readonly<Record<string, string | number>>;
}

export interface KindFailure {
  readonly kind: 'failure';
  /** Engine diagnostics; empty if the code itself crashed. */
  readonly issues: readonly KindIssue[];
  /** Raw exception text when there are no diagnostics. */
  readonly message?: string;
}

export type KindResult = KindSuccess | KindFailure;

export interface KindRunOptions {
  readonly signal?: AbortSignal;
  /** Fraction of work done, 0…1, never decreases. */
  readonly onProgress?: (fraction: number) => void;
}

/**
 * The Worker half of a kind. `Request` is a plain JSON-compatible structure: it travels through `postMessage`
 * and into a link. The same request gives a byte-for-byte identical `blueprintString`.
 */
export interface FactoryKindEngine<Request> {
  readonly id: FactoryKindId;
  /** Version of the `encode` format; `decode` reads all previous ones. */
  readonly schema: number;
  defaultRequest(catalog: IGameDataCatalog): Request;
  /** The shortest JSON-compatible record for a link. */
  encode(request: Request): unknown;
  /** `undefined` — the record was not parsed; throws no exceptions. */
  decode(value: unknown, schema: number, catalog: IGameDataCatalog): Request | undefined;
  /**
   * Game data set of the request. Without the method, the base game. The worker and the application load the catalog for
   * `run` and result reports by it; Space Age as a lazy chunk and only for a request that chose it.
   */
  gameData?(request: Request): GameDataId;
  /** The same for a link record: `decode` receives the catalog of this set. Without the method, the base game. */
  recordGameData?(value: unknown, schema: number): GameDataId;
  /** Builds the blueprint and runs the kind's validation; validation errors give a `KindFailure`, not an exception. */
  run(request: Request, catalog: IGameDataCatalog, options?: KindRunOptions): Promise<KindResult>;
}

export interface KindFormProps<Request> {
  readonly value: Request;
  readonly onChange: (next: Request) => void;
  /** Advanced site mode: show machine choice and other optional fields. */
  readonly advanced: boolean;
}

/**
 * The main thread half of a kind. Texts are the kind's own dictionaries: kind name (`title`), form labels,
 * `KindFact.key` keys and diagnostic codes (`issue.<CODE>`).
 */
export interface FactoryKindUi<Request> {
  readonly id: FactoryKindId;
  readonly Form: ComponentType<KindFormProps<Request>>;
  /** Texts by language (`i18n/locales`). */
  readonly messages: KindMessages;
  /** The "Analysis" page has nothing to say of such a blueprint (robots, space, belts without machines), so the result does not lead there. */
  readonly isBeyondAnalysis?: true;
  /**
   * The same request with another data set, for a kind where the player chooses it; the surface is the default one of the
   * set. Without the method the set follows from the request.
   */
  changeGameData?(request: Request, next: GameDataId): Request;
}
