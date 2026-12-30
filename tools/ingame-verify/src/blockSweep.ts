import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { addBlock, loadOf } from './blockCases.js';
import type { DistinctBlock } from './blockCases.js';
import type { BookOutcome, BookRequest, CollectorMessage } from './blockCollect.js';
import { TOOL_DIR } from './stand.js';

/** Books of all surface targets and the distinct blocks they consist of (`verify:blocks collect`). */
export const BLOCKS_DIR = path.join(TOOL_DIR, '.work', 'blocks');
const ROOT = path.resolve(TOOL_DIR, '..', '..');

export interface Book { item: string; rate: number; keys: string[]; refused?: string; ms: number }
export interface SurfaceBlocks { surface: string; rates: number[]; books: Book[]; blocks: DistinctBlock[] }

const fileOf = (surface: string) => path.join(BLOCKS_DIR, `${surface}.json.gz`);

/** A block in the file: `min` is written only when it differs from `max`. */
type StoredBlock = Omit<DistinctBlock, 'min'> & Partial<Pick<DistinctBlock, 'min'>>;

/** One line per block: all Fulgora blueprints together exceed the longest JavaScript string. */
export function readSurface(surface: string): SurfaceBlocks | undefined {
  if (!existsSync(fileOf(surface))) return undefined;
  const bytes = gunzipSync(readFileSync(fileOf(surface)));
  const lines: string[] = [];
  for (let from = 0; from < bytes.length;) {
    const to = bytes.indexOf(10, from);
    const end = to < 0 ? bytes.length : to;
    if (end > from) lines.push(bytes.subarray(from, end).toString('utf8'));
    from = end + 1;
  }
  const header = JSON.parse(lines[0]!) as Omit<SurfaceBlocks, 'blocks'>;
  return { ...header, blocks: lines.slice(1).map((line) => JSON.parse(line) as StoredBlock).map((block) => ({ ...block, min: block.min ?? block.max })) };
}

export const collectedSurfaces = (): string[] =>
  existsSync(BLOCKS_DIR) ? readdirSync(BLOCKS_DIR).filter((name) => name.endsWith('.json.gz')).map((name) => name.slice(0, -'.json.gz'.length)).sort() : [];

function start(surface: string): Promise<{ child: ChildProcess; targets: string[] }> {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(ROOT, 'node_modules', 'vite-node', 'vite-node.mjs'),
      ['-c', path.join(TOOL_DIR, 'vite.requests.config.mjs'), path.join(TOOL_DIR, 'src', 'blockCollect.ts'), surface],
      { execArgv: ['--max-old-space-size=3000'], cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
    child.once('message', (message: CollectorMessage) => resolve({ child, targets: 'targets' in message ? message.targets[surface]! : [] }));
    child.once('exit', (code) => reject(new Error(`${surface}: the generator stopped before it was ready (${code})`)));
  });
}

function ask(child: ChildProcess, request: BookRequest, limitMs: number): Promise<BookOutcome> {
  return new Promise((resolve) => {
    const settle = (outcome: BookOutcome) => {
      clearTimeout(timer);
      child.removeAllListeners('message').removeAllListeners('exit');
      resolve(outcome);
    };
    const failed = (refused: string) => settle({ ...request, blocks: [], refused, ms: limitMs });
    const timer = setTimeout(() => failed(`timeout: no book in ${limitMs / 1000} s`), limitMs);
    child.once('message', (message: CollectorMessage) => ('outcome' in message ? settle(message.outcome) : failed('protocol')));
    child.once('exit', (code) => failed(`the generator stopped (${code})`));
    child.send(request);
  });
}

/** Collects one surface: `jobs` generators, time limit per book. */
export async function collectSurface(surface: string, rates: number[], jobs: number, limitMs: number): Promise<SurfaceBlocks> {
  const blocks = new Map<string, DistinctBlock>();
  const books: Book[] = [];
  const first = await start(surface);
  const queue = rates.flatMap((rate) => first.targets.map((item): BookRequest => ({ surface, item, rate })));
  const total = queue.length;
  const lane = async (child: ChildProcess | undefined) => {
    for (let request = queue.shift(); request; request = queue.shift()) {
      child ??= (await start(surface)).child;
      const outcome = await ask(child, request, limitMs);
      if (outcome.refused?.startsWith('timeout') || child.exitCode !== null) {
        child.kill();
        child = undefined;
      }
      const book = `${outcome.item}@${outcome.rate}`;
      const keys = outcome.blocks.map(({ spatial, production, stamp, products }) =>
        addBlock(blocks, surface, stamp, products, { book, spatial, production, load: loadOf(spatial) }));
      books.push({ item: outcome.item, rate: outcome.rate, keys, ...(outcome.refused && { refused: outcome.refused }), ms: outcome.ms });
      if (books.length % 50 === 0) console.log(`${surface}: ${books.length}/${total} books, ${blocks.size} distinct blocks`);
    }
    child?.kill();
  };
  await Promise.all(Array.from({ length: jobs }, (_, index) => lane(index === 0 ? first.child : undefined)));
  // The order does not depend on which generator finished first.
  const order = (a: string, b: string) => (a < b ? -1 : 1);
  const result: SurfaceBlocks = {
    surface, rates, books: books.sort((a, b) => a.rate - b.rate || order(a.item, b.item)), blocks: [...blocks.values()].sort((a, b) => order(a.key, b.key))
  };
  for (const block of result.blocks) block.books.sort(order);
  mkdirSync(BLOCKS_DIR, { recursive: true });
  const { blocks: all, ...header } = result;
  const lines = [header, ...all.map((block): StoredBlock => (block.min === block.max ? { ...block, min: undefined } : block))];
  writeFileSync(fileOf(surface), Buffer.concat(lines.map((line) => gzipSync(`${JSON.stringify(line)}\n`))));
  return result;
}
