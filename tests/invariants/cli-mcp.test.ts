import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { generateBlueprint } from 'factorio-blueprint-studio';
import { problems } from '../../packages/cli/src/mcp/schema';
import { linesOf } from '../../packages/cli/src/mcp/server';
import { tools } from '../../packages/cli/src/mcp/tools';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Beside the sources: the bundle looks for `highs` and `pako` from there, and for the version in `../package.json`.
mkdirSync(path.join(root, 'packages/cli/.work'), { recursive: true });
const bundle = path.join(root, 'packages/cli/.work');
const { version } = JSON.parse(readFileSync(path.join(root, 'packages/cli/package.json'), 'utf8')) as { version: string };
const files = mkdtempSync(path.join(tmpdir(), 'fbs-mcp-'));

interface Answer { id: unknown; result?: Record<string, unknown>; error?: { code: number; message: string; data?: unknown } }
interface ToolAnswer { content: Array<{ type: string; text: string }>; isError?: boolean }

/** The real server as a child process. Every line of its stdout must be a protocol message. */
class Client {
  readonly child: ChildProcessWithoutNullStreams;
  readonly lines: string[] = [];
  private readonly waiting: Array<{ id: unknown; resolve: (answer: Answer) => void }> = [];
  private id = 0;

  constructor() {
    this.child = spawn(process.execPath, [path.join(bundle, 'cli.js'), 'mcp']);
    this.child.stderr.resume();
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      this.lines.push(line);
      const parsed = JSON.parse(line) as Answer | Answer[];
      for (const answer of [parsed].flat()) {
        const index = this.waiting.findIndex(({ id }) => id === answer.id);
        if (index >= 0) this.waiting.splice(index, 1)[0]!.resolve(answer);
      }
    });
  }

  write(text: string): void {
    this.child.stdin.write(text);
  }

  answerTo(id: unknown): Promise<Answer> {
    return new Promise((resolve) => this.waiting.push({ id, resolve }));
  }

  request(method: string, params?: object, id: number = ++this.id): Promise<Answer> {
    const answer = this.answerTo(id);
    this.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params && { params }) })}\n`);
    return answer;
  }

  async call(name: string, args: object): Promise<ToolAnswer> {
    return (await this.request('tools/call', { name, arguments: args })).result as unknown as ToolAnswer;
  }
}

let open: Client | undefined;
const client = () => (open = new Client());

beforeAll(async () => {
  const source = (name: string) => path.join(root, `packages/${name}/src/index.ts`);
  await build({
    entryPoints: [path.join(root, 'packages/cli/src/cli.ts')], outdir: bundle, bundle: true, splitting: true, format: 'esm', platform: 'node',
    target: 'node22', external: ['highs', 'pako'], logLevel: 'error',
    alias: { '@fbs/ir': source('ir'), '@fbs/data': source('data'), '@fbs/engine': source('engine'), '@fbs/solver-highs': source('solver-highs') }
  });
}, 60_000);
afterEach(() => {
  open?.child.kill();
  open = undefined;
});
afterAll(() => {
  rmSync(files, { recursive: true });
  rmSync(bundle, { recursive: true });
});

describe('mcp server process', () => {
  it('agrees on a version, lists tools and builds the blueprint of the library', async () => {
    const mcp = client();
    const { result } = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'factorio-blueprint-studio', version } });
    mcp.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const listed = (await mcp.request('tools/list')).result!.tools;
    expect(listed).toEqual(JSON.parse(JSON.stringify(tools)));

    const answer = await mcp.call('generate_blueprint', { targets: [{ item: 'iron-gear-wheel', ratePerSecond: 2 }], modulePreset: 'prod-only', drawing: true });
    expect(answer.isError).toBeUndefined();
    const [summary, drawing, blueprint] = answer.content.map(({ text }) => text);
    const expected = await generateBlueprint({ targets: [{ item: 'iron-gear-wheel', ratePerSecond: 2 }], modulePreset: 'prod-only' });
    expect(blueprint).toBe(expected.blueprint);
    expect(drawing).toContain(expected.parts[0]!.ascii);
    expect(summary).toContain('iron-ore/s');
    expect(summary).not.toContain(expected.blueprint);

    const checked = await mcp.call('check_blueprint', { blueprint });
    expect(checked.content[0]!.text).toContain('0 errors, 0 warnings');
    expect((await mcp.call('describe_blueprint', { blueprint })).content[0]!.text).toContain('iron-gear-wheel in');
    expect((await mcp.call('analyse_blueprint', { blueprint })).content[0]!.text).toMatch(/Makes 2(\.\d+)? iron-gear-wheel\/s/);
    const raised = await mcp.call('upgrade_blueprint', { blueprint, levels: { belts: 'fast-transport-belt' } });
    expect(raised.content[0]!.text).toContain('x fast-transport-belt');
    expect((await mcp.call('describe_blueprint', { blueprint: raised.content[1]!.text })).content[0]!.text).not.toMatch(/\d transport-belt/);
  }, 60_000);

  it('survives malformed input and says what was wrong', async () => {
    const mcp = client();
    const broken = mcp.answerTo(null);
    mcp.write('this is not json\n');
    expect((await broken).error!.code).toBe(-32700);
    for (const text of ['42', '[]', '{"id":1}', '{"jsonrpc":"2.0","id":{},"method":"ping"}', '{"jsonrpc":"2.0","id":null,"method":"ping"}']) {
      const answer = mcp.answerTo(null);
      mcp.write(`${text}\n`);
      expect((await answer).error!.code).toBe(-32600);
    }
    // Nothing here has an answer; the ping after them is the next line of the output.
    const before = mcp.lines.length;
    mcp.write('\n\r\n{"jsonrpc":"2.0","method":"notifications/unknown"}\n{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":77}}\n{"jsonrpc":"2.0","id":5,"result":{}}\n');
    expect((await mcp.request('ping', undefined, 1000)).result).toEqual({});
    expect(mcp.lines.length).toBe(before + 1);

    expect((await mcp.request('resources/list')).error!.code).toBe(-32601);
    expect((await mcp.request('tools/call', { name: 'format_disk' })).error).toMatchObject({ code: -32602, message: expect.stringContaining('generate_blueprint') });
    expect((await mcp.request('tools/call', { name: 'find_items', arguments: 'iron' })).error!.code).toBe(-32602);
    expect((await mcp.request('initialize', {})).error!.code).toBe(-32602);
    expect((await mcp.request('initialize', { protocolVersion: '1999-01-01' })).result!.protocolVersion).toBe('2025-11-25');

    // A message in two chunks that split a character, and a batch.
    const split = new TextEncoder().encode('{"jsonrpc":"2.0","id":"я","method":"ping"}\r\n');
    const answer = mcp.answerTo('я');
    mcp.child.stdin.write(split.slice(0, 23));
    await new Promise((resolve) => setTimeout(resolve, 50));
    mcp.child.stdin.write(split.slice(23));
    expect((await answer).result).toEqual({});
    const batch = Promise.all([mcp.answerTo(501), mcp.answerTo(502)]);
    mcp.write('[{"jsonrpc":"2.0","id":501,"method":"ping"},{"jsonrpc":"2.0","id":502,"method":"ping"}]\n');
    expect(await batch).toHaveLength(2);
  }, 60_000);

  it('serves the revision without a handshake', async () => {
    const mcp = client();
    const meta = (protocolVersion: string) => ({ _meta: { 'io.modelcontextprotocol/protocolVersion': protocolVersion, 'io.modelcontextprotocol/clientCapabilities': {} } });
    expect((await mcp.request('server/discover', meta('2026-07-28'))).result)
      .toMatchObject({ resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, cacheScope: 'public' });
    expect((await mcp.request('tools/list', meta('2026-07-28'))).result).toMatchObject({ resultType: 'complete', ttlMs: expect.any(Number) });
    expect((await mcp.request('tools/call', { name: 'find_items', arguments: { query: 'circuit' }, ...meta('2026-07-28') })).result)
      .toMatchObject({ resultType: 'complete', content: [{ text: expect.stringContaining('electronic-circuit') }] });
    expect((await mcp.request('tools/list', meta('2099-01-01'))).error).toMatchObject({ code: -32022, data: { supported: ['2026-07-28'], requested: '2099-01-01' } });
  }, 60_000);

  it('turns every failure of a tool into an answer', async () => {
    const mcp = client();
    const target = { item: 'iron-plate', ratePerSecond: 1 };
    const wrong: Array<[string, object, string]> = [
      ['generate_blueprint', {}, 'arguments.targets is missing'],
      ['generate_blueprint', { targets: [{ item: 'iron-plate' }] }, 'arguments.targets[0].ratePerSecond is missing'],
      ['generate_blueprint', { targets: [target], beacons: 8 }, 'arguments.beacons is unknown; known: targets'],
      ['generate_blueprint', { targets: [target], belt: 'green' }, '"yellow", "red"'],
      ['generate_blueprint', { targets: [{ ...target, item: 'iron-plat' }] }, 'Similar: iron-plate'],
      ['generate_blueprint', { targets: [target], sciencePacks: ['red'] }, 'Known: automation-science-pack'],
      ['generate_blueprint', { targets: [target], outputPath: 'here.txt' }, 'not an absolute path'],
      ['generate_blueprint', { targets: [target], outputPath: path.join(files, 'missing', 'here.txt') }, 'There is no folder'],
      ['check_blueprint', {}, 'Give either blueprint or path'],
      ['check_blueprint', { blueprint: 'nonsense' }, 'not a readable blueprint string'],
      ['check_blueprint', { path: path.join(files, 'missing.txt') }, 'Cannot read the file'],
      ['check_blueprint', { path: files }, 'Cannot read the file'],
      ['describe_blueprint', { blueprint: '0eNo=' }, 'not a readable blueprint string'],
      ['find_items', { query: 'iron', limit: 0 }, 'at least 1']
    ];
    for (const [name, args, message] of wrong) {
      const { isError, content } = await mcp.call(name, args);
      expect(content[0]!.text).toContain(message);
      expect(isError).toBe(true);
    }
    expect((await mcp.call('find_items', { query: 'iron plate' })).content[0]!.text).toContain('iron-plate: 1 iron-ore -> 1 iron-plate, 3.2 s, in');
    // A recipe that has no item of its name.
    expect((await mcp.call('find_items', { query: 'kovarex' })).content[0]!.text).toMatch(/^Recipes \(1 of 1\):\n {2}kovarex-enrichment-process: /);
    expect((await mcp.call('find_items', { query: 'zzzzqqq' })).content[0]!.text).toContain('No item or recipe');
  }, 60_000);

  it('keeps long strings out of the answer and saves them only to a new file', async () => {
    const mcp = client();
    const request = { targets: [{ item: 'iron-plate', ratePerSecond: 30 }] };
    const { blueprint } = await generateBlueprint(request);
    const without = await mcp.call('generate_blueprint', { ...request, maxStringLength: 100 });
    expect(without.content).toHaveLength(1);
    expect(without.content[0]!.text).toContain(`${blueprint.length} characters and is left out`);

    const outputPath = path.join(files, 'plates.txt');
    const saved = await mcp.call('generate_blueprint', { ...request, outputPath });
    expect(saved.content).toHaveLength(1);
    expect(readFileSync(outputPath, 'utf8').trim()).toBe(blueprint);
    expect((await mcp.call('check_blueprint', { path: outputPath })).content[0]!.text).toContain('0 errors');

    writeFileSync(outputPath, 'mine');
    const again = await mcp.call('generate_blueprint', { ...request, outputPath });
    expect(again).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('already exists') }] });
    expect(readFileSync(outputPath, 'utf8')).toBe('mine');
  }, 60_000);

  it('answers a ping during a long task, cancels the task and goes on', async () => {
    const mcp = client();
    // Seconds of work, and far more than the ping needs.
    void mcp.request('tools/call', { name: 'generate_blueprint', arguments: { targets: [{ item: 'utility-science-pack', ratePerSecond: 20 }] } }, 900);
    expect((await mcp.request('ping')).result).toEqual({});
    // Waits for its turn behind the long task, so it answers soon only if the cancelled one really stopped.
    const next = mcp.call('find_items', { query: 'circuit' });
    mcp.write('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":900}}\n');
    expect((await next).content[0]!.text).toContain('electronic-circuit');
    expect(mcp.lines.some((line) => (JSON.parse(line) as Answer).id === 900)).toBe(false);
  }, 120_000);

  it('ends when the client closes stdin, also during a task', async () => {
    const mcp = client();
    void mcp.request('tools/call', { name: 'generate_blueprint', arguments: { targets: [{ item: 'utility-science-pack', ratePerSecond: 20 }] } });
    await mcp.request('ping');
    const code = new Promise((resolve) => mcp.child.on('exit', resolve));
    mcp.child.stdin.end();
    expect(await code).toBe(0);
  }, 30_000);
});

describe('parts of the server', () => {
  it('skips a line that is too long and reads the next one', async () => {
    async function* stream() {
      for (const text of ['ab', 'cdefgh', 'ij\nklm\n', 'n']) yield new TextEncoder().encode(text);
    }
    const lines: Array<string | undefined> = [];
    for await (const line of linesOf(stream(), 5)) lines.push(line);
    expect(lines).toEqual([undefined, 'klm', 'n']);
  });

  it('describes its arguments with schemas that reject names inherited by every object', () => {
    const [{ inputSchema }] = tools as [typeof tools[number]];
    expect(problems({ targets: [], constructor: 1 }, inputSchema as never).join()).toMatch(/at least 1 element.*constructor is unknown/);
    expect(problems(null, inputSchema as never)).toEqual(['arguments must be of type object, not null']);
  });
});
