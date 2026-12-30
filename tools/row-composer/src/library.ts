import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinearProductionSolver } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { emitBlueprint } from '../../../packages/engine/src/rows/emit.js';
import { ROW_MODEL_VERSION, buildRowProblem } from '../../../packages/engine/src/rows/model.js';
import { rebuild } from '../../../packages/engine/src/rows/replay.js';
import type { StoredPlacement } from '../../../packages/engine/src/rows/replay.js';
import { ROW_LIBRARY_SCHEMA, rowProblemFingerprint } from '../../../packages/engine/src/rows/rowLibrary.js';
import type { RowLibrary, RowLibraryEntry, RowLibraryWorkshop, RowStandRecord } from '../../../packages/engine/src/rows/rowLibrary.js';
import { denseEntry, denseIds } from './dense.js';
import { entryOf, stackEntry, workshopShape } from './entry.js';
import { readFactory } from './factory.js';
import { PASSING_SHARES, chainsOf, partitionOf, readPlacement, reservesOf, scenarioById } from './problem.js';
import { VANILLA_ROW_PROTOTYPES } from './prototypes.js';

/**
 * Generator of the engine row factory library (`npm run rows:library`). Source — `library.json` (which scenarios, the
 * pinned string SHA-256 and the stand record) and `placements/`: each factory is reproduced by engine code, and the file
 * `packages/engine/src/rows/library/rowLibrary.generated.ts` is written only if the SHA-256 of every string matched the
 * pinned one. A mismatch is a refusal: a golden is not rewritten silently, and new bytes pass the stand first.
 */

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const librarySourceFile = path.join(toolDir, 'library.json');
export const libraryFile = path.resolve(toolDir, '../../packages/engine/src/rows/library/rowLibrary.generated.ts');

/** A `library.json` row: the only place where the pinned SHA-256 and stand figures are written by hand. */
export interface LibrarySource {
  scenario: string;
  kind: RowLibraryEntry['kind'];
  /** SHA-256 of the blueprint string reproduction must give (golden of `tests/invariants/row-golden.test.ts`). */
  sha256: string;
  /** Stand run; `null` — not recorded yet. */
  stand: RowStandRecord | null;
}

export function readLibrarySources(): LibrarySource[] {
  return JSON.parse(readFileSync(librarySourceFile, 'utf8')) as LibrarySource[];
}

function stored(id: string): StoredPlacement {
  const placement = readPlacement(id);
  if (!placement) throw new Error(`No stored placement for ${id}`);
  // The engine accepts no tolerated validator false alarms: such a record does not go into the library.
  if (placement.allow) throw new Error(`${id} accepts validator alarms (${placement.allow.join(', ')}): not a library record`);
  // Relaxation of the flow rule only where justified; an extra or forgotten field does not go into the record.
  if (placement.passing !== PASSING_SHARES[id]) throw new Error(`${id}: stored passing share differs from PASSING_SHARES`);
  if (JSON.stringify(placement.reserves ?? []) !== JSON.stringify(reservesOf(id))) throw new Error(`${id}: stored reserves differ from FLUID_RESERVES`);
  return placement;
}

/** Offline candidate without a stand proof. The library generator checks the pinned SHA separately. */
export async function candidateEntry(source: Pick<LibrarySource, 'scenario' | 'kind'>, catalog: IGameDataCatalog): Promise<RowLibraryEntry> {
  const { scenario: id, kind } = source;
  const scenario = scenarioById(id);
  const { intent } = scenario;
  const graph = await new LinearProductionSolver().solve(intent, catalog);
  let blueprint: WiredBlueprint;
  let workshops: RowLibraryWorkshop[];
  if (kind === 'whole') {
    const placement = stored(id);
    if (JSON.stringify(placement.chains ?? []) !== JSON.stringify(chainsOf(id))) throw new Error(`${id}: stored chains differ from DIRECT_CHAINS`);
    const problem = buildRowProblem(graph, intent, catalog, VANILLA_ROW_PROTOTYPES, placement.share, placement.orePorts, new Map(), undefined, placement.chains);
    const { placement: layout, routing } = rebuild(placement, problem, catalog);
    blueprint = emitBlueprint(problem, layout, routing, catalog, id, placement.reserves);
    workshops = [{ id: '', graph, expect: workshopShape(blueprint), portPlan: { links: {} }, placement, problem: rowProblemFingerprint(problem) }];
  } else {
    const found = await partitionOf(scenario, catalog);
    const factory = readFactory(id);
    if (!found || !factory) throw new Error(`${id}: no partition or no stored factory (run compose first)`);
    const placements = Object.fromEntries(found.workshops.map(({ id: workshop }) => [workshop, stored(`${id}--${workshop}`)]));
    return stackEntry({ id, graph, intent, partition: found, factory, placements }, catalog);
  }
  return entryOf({ id, graph, intent, kind, workshops }, blueprint, catalog);
}

/**
 * A dense factory replaces the record of the same request only if it passed the stand with these bytes and is no larger
 * in area or entities. The old record stays as planner workshops: the proofs of mixes, seams and lower rates rest on it.
 */
function adopt(entries: RowLibraryEntry[], dense: RowLibraryEntry): void {
  const { id, key, expect, stand } = dense;
  if (!stand || stand.blueprintSha256 !== expect.sha256) throw new Error(`${id}: no stand run of these bytes`);
  if (stand.measured < stand.planned * (1 - stand.tolerance)) throw new Error(`${id}: the stand run misses the plan`);
  const at = entries.findIndex((entry) => entry.key === key && !entry.unitOnly);
  const old = entries[at];
  if (old && (expect.width * expect.height > old.expect.width * old.expect.height || expect.entities > old.expect.entities)) {
    throw new Error(`${id} is larger than ${old.id}; refusing to replace it`);
  }
  if (old) entries[at] = { ...old, unitOnly: true };
  entries.push(dense);
}

/** Library from `library.json`, `placements/` and `candidates/dense/` by engine code. */
export async function buildRowLibrary(catalog: IGameDataCatalog): Promise<RowLibrary> {
  const sources = [...readLibrarySources()].sort((a, b) => (a.scenario < b.scenario ? -1 : a.scenario > b.scenario ? 1 : 0));
  const entries: RowLibraryEntry[] = [];
  for (const source of sources) {
    const entry = await candidateEntry(source, catalog);
    const hash = entry.expect.sha256;
    if (hash !== source.sha256) {
      throw new Error(`${source.scenario}: the engine gives SHA-256 ${hash}, library.json pins ${source.sha256}. Refusing to write: new bytes need a stand run first`);
    }
    entries.push(source.stand ? { ...entry, stand: source.stand } : entry);
  }
  for (const id of denseIds()) adopt(entries, await denseEntry(id, catalog));
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const served = entries.filter(({ unitOnly }) => !unitOnly);
  if (new Set(served.map(({ key }) => key)).size !== served.length) throw new Error('Two library entries share a graph key');
  return { schema: ROW_LIBRARY_SCHEMA, catalogVersion: catalog.version, modelVersion: ROW_MODEL_VERSION, prototypes: { ...VANILLA_ROW_PROTOTYPES }, entries };
}

/** Indented JSON where arrays of primitive values stand on one line. */
export function format(value: unknown, indent: string): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    if (value.every((item) => item === null || typeof item !== 'object')) return `[${value.map((item) => JSON.stringify(item)).join(', ')}]`;
    return `[\n${value.map((item) => `${inner}${format(item, inner)}`).join(',\n')}\n${indent}]`;
  }
  const fields = Object.entries(value).filter(([, item]) => item !== undefined);
  if (!fields.length) return '{}';
  return `{\n${fields.map(([name, item]) => `${inner}${JSON.stringify(name)}: ${format(item, inner)}`).join(',\n')}\n${indent}}`;
}

export function renderRowLibrary(library: RowLibrary): string {
  return `// Generated by \`npm run rows:library\` (tools/row-composer). Do not edit by hand.
import type { RowLibrary } from '../rowLibrary.js';

export const rowLibrary: RowLibrary = ${format(library, '')};
`;
}

/** `rows:library`: writes the library file; with `check` only compares it with what reproduction gives. */
export async function runLibrary(catalog: IGameDataCatalog, check: boolean): Promise<{ ok: boolean; text: string }> {
  const library = await buildRowLibrary(catalog);
  const rendered = renderRowLibrary(library);
  const lines = library.entries.map(({ id, kind, unitOnly, expect }) =>
    `${id}: ${kind}${unitOnly ? ' (workshops only)' : ''}, ${expect.width}x${expect.height} = ${expect.width * expect.height}, ${expect.entities} entities, SHA-256 ${expect.sha256.slice(0, 8)}`);
  if (check) {
    // Git on Windows returns the file with CRLF (`core.autocrlf`): the text is compared, not the line endings.
    const ok = readFileSync(libraryFile, 'utf8').replace(/\r\n/g, '\n') === rendered;
    return { ok, text: [...lines, ok ? `${library.entries.length} entries, the library is up to date` : 'The library is stale: run npm run rows:library'].join('\n') };
  }
  writeFileSync(libraryFile, rendered);
  return { ok: true, text: [...lines, `${library.entries.length} entries written to ${libraryFile}`].join('\n') };
}
