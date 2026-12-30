import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { createStampValidation } from '@fbs/engine';
import { emitBlueprint } from '../../packages/engine/src/rows/emit';
import { JointRouter } from '../../packages/engine/src/rows/jointRouter';
import { plainExp, plainLog, plainRoot } from '../../packages/engine/src/rows/plainMath';
import { packPlacement, packSelection, reachOf, rebuild, unpackPlacement, unpackSelection } from '../../packages/engine/src/rows/replay';
import type { StoredPlacement } from '../../packages/engine/src/rows/replay';
import { encodeRowProblem, poleDefects, searchRowsOnKernel } from '../../packages/engine/src/rows/searchKernel';
import { searchJoint } from '../../tools/row-composer/src/joint';
import { seededRandom } from '../../tools/row-composer/src/place';
import { readPlacement } from '../../tools/row-composer/src/problem';
import { kernelSearchJoint, loadSearchKernel } from '../../tools/row-composer/src/searchKernel';
import { BEACON_CASES, SEARCH_CASES, readSearchRecord, recordedProblem, replayState, runSearch, searchRecordNames } from '../../tools/row-composer/src/searchRecord';

/**
 * Workshop search on the Rust kernel. The records in `tools/row-composer/parity/search/` are the truth for `cargo test`
 * (`crates/rows/tests/search_parity.rs`), so they must also reproduce on the current TypeScript: a change of the router,
 * blueprint or poles without a new record (`npm run rows:probe -- record-search`) fails here. Tests with the kernel run
 * only if it is built (`npm run rows:wasm`).
 */
const catalog = new VanillaCatalog();
const names = searchRecordNames();
const kernel = loadSearchKernel();

describe('Workshop search on the Rust kernel: records and own math', () => {
  it('logarithm, exponent and square root — the same bits as in crates/rows/src/plain.rs', () => {
    const random = seededRandom(1);
    const view = new DataView(new ArrayBuffer(8));
    let hash = 0n;
    for (let index = 0; index < 1_000; index++) {
      const x = random();
      expect(Math.abs(plainLog(x) - Math.log(x))).toBeLessThan(1e-14);
      for (const value of [plainLog(x), plainExp(-20 * x), plainRoot(0.004, 1 + 1e4 * x)]) {
        view.setFloat64(0, value);
        hash = BigInt.asUintN(64, (hash ^ view.getBigUint64(0)) * 0x100000001b3n);
      }
    }
    expect(hash.toString(16)).toBe('a3d783ae2c9fc4d9');
    expect([plainLog(0), plainLog(1), plainExp(0), plainExp(-1e9)]).toEqual([-Infinity, 0, 1, 0]);
  });

  it('every problem has a record', () => {
    expect(names).toEqual([...SEARCH_CASES, ...BEACON_CASES].map(({ id }) => `${id}.json.gz`).sort());
  });

  it.each(names)('%s: the problem, layouts and search are the same on the current TypeScript', { timeout: 120_000 }, async (name) => {
    const record = readSearchRecord(name);
    const problem = await recordedProblem(record.id, catalog);
    const reach = reachOf(problem, catalog);
    expect(JSON.parse(encodeRowProblem(problem, reach, catalog))).toEqual(record.problem);
    const joint = new JointRouter(problem, reach, record.dropped, record.passing);
    const defects = poleDefects(problem, catalog);
    // Every fourth state: the rest on the same rules is checked by `cargo test`.
    record.states.forEach((state, index) => {
      if (index % 4 === 0) expect(replayState(joint, defects, state), `layout ${index}`).toEqual(state);
    });
    const search = record.searches[0]!;
    expect(JSON.parse(JSON.stringify(runSearch(problem, catalog, search.options)))).toEqual(search);
  });
});

describe('Search candidates (tools/row-composer/candidates)', () => {
  it('every workshop reproduces without validator errors', { timeout: 120_000 }, async () => {
    const files = readdirSync('tools/row-composer/candidates').filter((name) => name.endsWith('.json') && !name.endsWith('.factory.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const stored = JSON.parse(readFileSync(`tools/row-composer/candidates/${file}`, 'utf8')) as StoredPlacement;
      const problem = await recordedProblem(stored.scenario, catalog);
      const { placement, routing } = rebuild(stored, problem, catalog);
      const blueprint = emitBlueprint(problem, placement, routing, catalog, file, stored.reserves ?? []);
      expect(createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error'), file).toEqual([]);
      expect(blueprint.width * blueprint.height, file).toBe(stored.area);
      expect(readPlacement(stored.scenario), file).toBeDefined();
    }
  });
});

describe.skipIf(!kernel)('Workshop search on the Rust kernel: the same answer as in searchJoint', () => {
  const answer = ({ placement, selection, routing, evaluated }: ReturnType<typeof searchJoint>) =>
    JSON.stringify({ placement: packPlacement(placement), selection: packSelection(selection), cost: routing.cost, feasible: routing.feasible, evaluated });

  it.each([
    ['automation-pack-red-compact', 3, 2_000, {}],
    ['pu2-red-compact-d1--processing-unit', 5, 1_500, { dropped: 25, flaw: 25, gap: 4, repair: 2, span: 40 }]
  ] as const)('%s: search with polishing', { timeout: 120_000 }, async (id, rows, steps, more) => {
    const problem = await recordedProblem(id, catalog);
    const reach = reachOf(problem, catalog);
    const options = { steps, minRows: rows, maxRows: rows, seed: 9, polish: 500, defects: poleDefects(problem, catalog), ...more };
    expect(answer(kernelSearchJoint(kernel!, catalog)(problem, reach, options))).toBe(answer(searchJoint(problem, reach, options)));
  });

  it.each(BEACON_CASES.map(({ id, pattern }) => [id, pattern] as const))('%s: search with beacon rows %s', { timeout: 120_000 }, async (id, pattern) => {
    const problem = await recordedProblem(id, catalog);
    const reach = reachOf(problem, catalog);
    const options = { steps: 1_500, minRows: 1, maxRows: 1, pattern, seed: 21, polish: 300, repair: 1, defects: poleDefects(problem, catalog) };
    expect(answer(kernelSearchJoint(kernel!, catalog)(problem, reach, options))).toBe(answer(searchJoint(problem, reach, options)));
  });

  it('polishing of a ready layout', { timeout: 60_000 }, async () => {
    const record = readSearchRecord('steel0.75-red-compact.json.gz');
    const problem = await recordedProblem(record.id, catalog);
    const reach = reachOf(problem, catalog);
    const flawed = record.states.find(({ flaws }) => flaws)!;
    const from = { placement: unpackPlacement(flawed, problem), selection: unpackSelection(flawed.selection, problem) };
    const options = { steps: 1, minRows: 2, maxRows: 2, seed: 4, polish: 800, defects: poleDefects(problem, catalog) };
    const found = kernelSearchJoint(kernel!, catalog)(problem, reach, options, from);
    expect(answer(found)).toBe(answer(searchJoint(problem, reach, options, from)));
    expect(options.defects(found.placement, found.routing)).toBe(0);
  });

  it('a new annealing around a ready layout: the engine evaluates the answer the same way, without a layout it is an error', { timeout: 60_000 }, async () => {
    const record = readSearchRecord('steel0.75-red-compact.json.gz');
    const problem = await recordedProblem(record.id, catalog);
    const reach = reachOf(problem, catalog);
    const flawed = record.states.find(({ flaws }) => flaws)!;
    const from = { placement: unpackPlacement(flawed, problem), selection: unpackSelection(flawed.selection, problem) };
    const options = { steps: 1_000, minRows: 2, maxRows: 2, seed: 4, polish: 800, repair: 2, heat: 0.02 };
    const found = searchRowsOnKernel(kernel!, problem, reach, catalog, options, from);
    expect(found).toMatchObject({ flaws: 0, routing: { feasible: true } });
    expect(answer(searchRowsOnKernel(kernel!, problem, reach, catalog, options, from))).toBe(answer(found));
    const checked = { ...options, defects: poleDefects(problem, catalog) };
    expect(answer(kernelSearchJoint(kernel!, catalog)(problem, reach, checked, from))).toBe(answer(searchJoint(problem, reach, checked, from)));
    expect(() => searchRowsOnKernel(kernel!, problem, reach, catalog, options)).toThrow('heat');
    expect(() => searchJoint(problem, reach, options)).toThrow('heat');
  });

  it('expensive defects of the last repair round: the kernel accepts the same layouts as the engine', { timeout: 60_000 }, async () => {
    // At fifth-round prices a channel with a few extra segments costs more than a thousand tracks.
    const problem = await recordedProblem('pu2-red-compact-d1--processing-unit', catalog);
    const reach = reachOf(problem, catalog);
    const options = { minRows: 5, maxRows: 5, steps: 150, seed: 3180907444, group: 4, dropped: 60, passing: 1, flaw: 1, gap: 1, repair: 5, span: 20, polish: 0 };
    const [ours, theirs] = [searchJoint(problem, reach, options), kernelSearchJoint(kernel!, catalog)(problem, reach, options)];
    expect(theirs.routing.cost).toBe(ours.routing.cost);
    expect(packPlacement(theirs.placement)).toEqual(packPlacement(ours.placement));
    expect(packSelection(theirs.selection)).toEqual(packSelection(ours.selection));
  });

  it('invalid texts are an error with an explanation', () => {
    expect(() => kernel!.rowSearch('{', '{}')).toThrow();
    expect(() => kernel!.rowSearch('{}', '{}')).toThrow('no field');
  });

  it('a row pattern without beacon rows in the problem is an error', async () => {
    const problem = await recordedProblem(SEARCH_CASES[0]!.id, catalog);
    expect(() => kernel!.rowSearch(encodeRowProblem(problem, reachOf(problem, catalog), catalog), JSON.stringify({ steps: 1, minRows: 1, maxRows: 1, seed: 1, pattern: 'BMB' }))).toThrow('row pattern');
  });
});
