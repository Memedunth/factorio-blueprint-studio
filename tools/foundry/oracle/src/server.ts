import { VanillaCatalog } from '@fbs/data';
import { evaluate, loadClasses, prepareClass, probeSummary } from './engine.js';
import type { CellSkeleton, PreparedClass } from './engine.js';

/**
 * The foundry oracle as a process: JSON line requests on stdin, JSON line answers on stdout. The foundry keeps one
 * process per run, so the catalog and the probe block are computed once.
 *
 * - `{"op":"probe","classId":…}`: probe block, rates, catalog facts, area of the current stamp and of the library cell;
 * - `{"op":"evaluate","classId":…,"skeleton":…,"ascii":bool}`: a cell through the engine (`evaluate` in `engine.ts`).
 */

const catalog = new VanillaCatalog();
const classes = loadClasses();
const prepared = new Map<string, PreparedClass>();

async function classOf(id: string): Promise<PreparedClass> {
  let found = prepared.get(id);
  if (!found) {
    const spec = classes.find((candidate) => candidate.id === id);
    if (!spec) throw new Error(`Unknown class ${id}`);
    found = await prepareClass(catalog, spec);
    prepared.set(id, found);
  }
  return found;
}

interface Request {
  op: 'probe' | 'evaluate';
  classId: string;
  skeleton?: CellSkeleton;
  ascii?: boolean;
  validate?: boolean;
}

async function handle(request: Request): Promise<unknown> {
  const prep = await classOf(request.classId);
  if (request.op === 'probe') return probeSummary(catalog, prep);
  if (request.op === 'evaluate' && request.skeleton) return evaluate(catalog, prep, request.skeleton, { validate: request.validate ?? true, ascii: request.ascii ?? false });
  throw new Error(`Bad request ${request.op}`);
}

let buffer = '';
let queue = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (!line) continue;
    queue = queue.then(async () => {
      try {
        const result = await handle(JSON.parse(line) as Request);
        process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.stack ?? error.message : String(error) })}\n`);
      }
    });
  }
});
process.stdin.on('end', () => {
  void queue.then(() => process.exit(0));
});
