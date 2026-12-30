import type { BlueprintScore } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import type { PlannerId } from '../generation/planner';
import type { GenerationSuccess } from '../generation/types';

/**
 * A saved result of the improver. The improvement depends on time and seed, so it cannot be reproduced from the request:
 * the `?r=<ID>` link opens exactly these bytes. `blueprintString` is what the player pastes into the game; `result` is
 * the full engine result for the blueprint, graph and reports (its `artifact.blueprintString` is the same).
 */
export interface StoredResult {
  /** Record schema; raised when the shape changes. */
  schema: 1;
  blueprintString: string;
  intent: ProductionIntent;
  planner: PlannerId;
  /** Engine and catalog versions the result was found with. */
  engine: string;
  catalog: string;
  /** Scoreboard score (area, then entities) and the score of the fast path for the same request. */
  score: BlueprintScore;
  baseline: BlueprintScore;
  /** Where the result comes from: the improver variant and the seed of the variant order. */
  origin: { variant: string; seed: number };
  result: GenerationSuccess;
}

/**
 * Port of the result storage: `save` returns an ID, `load` gives the record with the blueprint string by ID. Behind it is
 * the browser's IndexedDB (the result is visible only in that browser).
 */
export interface ResultStore {
  save(record: StoredResult): Promise<string>;
  /** `undefined` when there is no such ID (or the storage is unavailable). */
  load(id: string): Promise<StoredResult | undefined>;
}

/** The ID is 22 base64url characters (128 bits). */
export const RESULT_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/**
 * Content-based ID: a hash of the blueprint string, request, planner and versions. The same result gives the same ID
 * (saving again duplicates nothing), and the ID does not depend on a server, so moving to another storage keeps it.
 * The hash is not cryptographic (cyrb128, 4 × 32 bits): it tells results apart but does not protect them.
 */
export function resultId({ blueprintString, intent, planner, engine, catalog }: Pick<StoredResult,
  'blueprintString' | 'intent' | 'planner' | 'engine' | 'catalog'>): string {
  const text = JSON.stringify([engine, catalog, planner, intent, blueprintString]);
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < text.length; i++) {
    const k = text.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  const bytes = new Uint8Array(16);
  const view = new DataView(bytes.buffer);
  [h1, h2, h3, h4].forEach((word, index) => view.setUint32(index * 4, word >>> 0));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** URL parameter with the ID of a saved result. */
export const resultParam = 'r';

/** The ID from the URL query string (`?r=<ID>`), if present and well-formed. */
export function resultIdFromSearch(search: string): string | undefined {
  const id = new URLSearchParams(search).get(resultParam);
  return id !== null && RESULT_ID_PATTERN.test(id) ? id : undefined;
}
