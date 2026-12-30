import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { VanillaCatalog } from '@fbs/data';
import { createStampValidation, renderGridToAscii } from '@fbs/engine';
import { ChannelSolver, useChannelBackend } from '../../../packages/engine/src/rows/channel.js';
import type { ChannelBackend } from '../../../packages/engine/src/rows/channel.js';
import { EmitError, PoleError, emitBlueprint } from '../../../packages/engine/src/rows/emit.js';
import { DROPPED_TRACKS, FLAW_TRACKS } from '../../../packages/engine/src/rows/jointRouter.js';
import { packPlacement, packSelection, reachOf, rebuild, unpackPlacement, unpackSelection } from '../../../packages/engine/src/rows/replay.js';
import type { StoredPlacement } from '../../../packages/engine/src/rows/replay.js';
import type { Placement, Routing } from '../../../packages/engine/src/rows/route.js';
import { DEFAULT_JOBS, SearchRefused, claimSearchSlot } from './guard.js';
import { DEFAULT_WARMUP_TICKS, verifyInGame, workRoot } from './ingame.js';
import { searchPlacement } from './place.js';
import { searchJoint } from './joint.js';
import { PASSING_SHARES, chainsOf, problemFor, readPlacement, reservesOf, splitId, writePlacement } from './problem.js';
import { report } from './report.js';
import { composeFactory, readFactory, writeFactory } from './factory.js';
import { comparePartition } from './compare.js';
import { splitErrors } from './tolerate.js';
import { ChannelRecorder, kernelBackend, loadChannelKernel, parseRecording, replayRecording } from './channelKernel.js';
import { runLibrary } from './library.js';
import { runShapes } from './shapes.js';
import { runStarts } from './starts.js';
import { searchStarts } from './searchStarts.js';
import { STAND_CASES, buildCase, standCase } from './gate/cases.js';
import { gateContext, runGate } from './gate/gate.js';
import { runCampaign } from './gate/campaign.js';
import type { CampaignRun } from './gate/campaign.js';
import { runIndependence } from './gate/independence.js';
import { formatP1b, p1bMatrix } from './gate/p1b.js';
import { formatP1c, runP1cDry } from './gate/p1c.js';
import { runP1cJudge } from './gate/p1cJudge.js';
import { formatRejudge, rejudgeDirs } from './gate/rejudge.js';
import { runSeams } from './gate/seams.js';
import { runVerified } from './gate/verified.js';
import { shapeOf } from './gate/run.js';
import { runKernelSearch } from './kernelRuns.js';
import { BEACON_CASES, SEARCH_CASES, recordSearch, writeSearchRecord } from './searchRecord.js';

const HELP = `Row composer probe.

  npm run rows:probe -- search --scenario <id> [--rows 3-6] [--seed 1] [--steps 40000] [--group 4]
                                     [--minutes 60] [--jobs 2] [--share yes|no] [--ore-ports 1] [--paths greedy|joint]
                                     placement search; placements/<id>.json changes only if the area is smaller;
                                     --seed 1-6 — several seeds in turn, --minutes — time limit per scenario,
                                     --jobs — how many search processes may run at once,
                                     --paths joint — annealing the placement together with the paths (src/joint.ts)
                                     for large workshops;
                                     --dropped 8 — cost of an extra channel segment there, in tracks;
                                     --from <json> — only polish an existing placement (.work/rejected/)
  npm run rows:probe -- kernel-search --scenario <id> [--rows 5-6] [--seeds 1-32] [--threads 6] [--minutes 5] [--steps 150000]
                                     [--group 4] [--dropped 25] [--flaw 5] [--gap 2] [--span <stack width>] [--repair 8] [--polish 100000]
                                     the same joint annealing on the native Rust kernel, many seeds in several threads;
                                     layouts accepted by the validator go to .work/valid/ (then adopt --file)
  npm run rows:probe -- record-search [--only <regex>]   search recordings parity/search/ for cargo test
  npm run rows:probe -- partition --scenario <id>   automatic split into workshops next to the manual one (src/workshops.ts)
  npm run rows:probe -- compose --scenario <id> [--mouth 1]   factory from the split's workshops: stack, trunk, search over copy order;
                                     --mouth 1 — a column of mouths between trunk and workshops: the validator takes each workshop's plan;
                                     placements/<id>.factory.json is written only if there are no errors
  npm run rows:probe -- show --scenario <id> [--factory yes]   ASCII blueprint and ValidationPipeline findings;
                                     two-level factory when there is no whole placement, or with --factory yes
  npm run rows:probe -- adopt --scenario <id> --file <json> [--allow THROUGHPUT_LOCAL_SUPPLY]
                                     check a rejected placement again and write it; --allow (also in search) accepts
                                     a known false alarm only if the supply covers the planned consumption (tolerate.ts)
  npm run rows:probe -- ingame --scenario <id> [--factory yes] [--warmup-ticks 36000]   run on the stand in Factorio
  npm run rows:probe -- report                   table next to the current composer (--scenario may be repeated)
  npm run rows:library [-- --check]              engine factory library (packages/engine/src/rows/library/) from library.json
  npm run rows:shapes [-- --check] [--from <dir>]other workshop shapes for column arrangement (rows/library/rowShapes.generated.ts):
                                                candidates/, shapes with beacon rows and placements from the named dirs
                                     and placements/; written only if the SHA-256 of every string matched the pinned one;
                                     --check only verifies the file (exit code 1 if stale)
  npm run rows:starts [-- --check | --search red:<item>=<rate>,<rate>]
                                     initial layouts of the live search (rows/library/rowStarts.generated.ts); --search adds
                                     factories found by the search to candidates/starts/, --check only verifies the file
  npm run rows:probe -- record-channels --scenario <id> [--rows 4] [--seed 1] [--steps 3000] [--paths greedy|joint] [--dropped 8]
                                     record the search's channel problems to parity/<id>.bin.gz for cargo test (crates/rows)
  npm run rows:probe -- bench-channels [--runs 5]   replay the parity/ recordings on TypeScript and on the Rust kernel (WASM):
                                     median time of the solve calls and number of mismatches

  --kernel ts|rust — channel problem solver: Rust kernel by default if built (npm run rows:wasm), otherwise
                     TypeScript; the blueprints do not depend on it

  npm run rows:gate [-- --refresh-baseline] [--only <id>] [--jobs 6]
                                     gate: request set H, copies of recorded workshops, metrics A and B,
                                     reports in .work/gate/; baseline — tools/row-composer/gate/baseline.json (cache)
  npm run rows:probe -- copies-ingame --case <id>|all [--warmup-ticks N] [--dry yes]
  npm run rows:probe -- copies-ingame --request <id>
                                     gate stand case (or any hit of set H) in Factorio with planned supply
                                     (plannedSupply) and a verdict per port; --dry yes only builds and validates
  npm run rows:probe -- campaign [--jobs 4] [--only <regex>] [--dry yes] [--control yes] [--set p1b|p1c] [--out campaign]
                                     stand campaign: all strategy shapes at the extreme loads;
                                     one line per run in .work/<out>/results.jsonl, a repeated launch continues from it;
                                     --dry yes only the matrix table; --control yes — the last of three copies gets
                                     6 % less raw material, the stand must fail it (dir .work/campaign-control);
                                     --set p1b — set P1b that checks the copy independence criterion (dir .work/p1b):
                                     clean and artificially coupled runs with the expectation written before measuring;
                                     does not go into verifiedRows;
                                     --set p1c — set P1-c (dir .work/p1c); the game runs only for a matrix whose prediction
                                     is written in tools/row-composer/sets/p1c-predictions.json (otherwise refused)
  npm run rows:probe -- verified [--out campaign] [--check]
                                     engine stand records (rows/library/verifiedRows.ts) from the campaign log; refused
                                     if any matrix run is missing or not ok; --check only verifies the file
  npm run rows:probe -- seams [--dir p1c] [--check]
                                     proven engine seams (rows/library/provenSeams.ts) from set P1-c; --check only verifies the file
  npm run rows:probe -- rejudge --dir <ingame dir> [--dir …]
                                     old stand runs re-judged by the verdict of each port, without the game
  npm run rows:probe -- copies [--dir campaign] [--control yes] [--set p1b] [--detail yes]
                                     P1 gate: whether copies in the stacks of a finished campaign are independent
                                     (read only, no game); report — .work/independence/<dir>.json;
                                     --control yes — the campaign with a starved copy;
                                     --set p1b — set P1b with the stand campaign and controls: code 0 only if every
                                     clean run passed and every coupled one was detected; --detail yes — a line per run
  npm run rows:probe -- p1c --dry yes [--write yes]
                                     set P1-c without the game: matrix and predictions, stand jobs, shifts, places and
                                     references, added-only control entities, S and liveness; compares against
                                     tools/row-composer/sets/p1c-predictions.json (--write yes writes it); counts and time estimate
  npm run rows:probe -- p1c [--detail yes] [--dir p1c]
                                     P1-c judge: only .work/p1c (log, dirs, matrix) and predictions; code 0 only when
                                     every component of every run matched the predicted one; report — .work/independence/p1c.json`;

const [command, ...rest] = process.argv.slice(2).filter((arg) => arg !== '--');
const values = new Map<string, string[]>();
for (let index = 0; index < rest.length; index++) {
  const name = rest[index]!.replace(/^--/, '');
  // A flag without a value (`--refresh-baseline`, `--check`): the next word is already another option.
  const value = rest[index + 1] === undefined || rest[index + 1]!.startsWith('--') ? '' : rest[++index]!;
  values.set(name, [...(values.get(name) ?? []), value]);
}
const last = (name: string, fallback: string) => values.get(name)?.at(-1) ?? fallback;
const catalog = new VanillaCatalog();

// The Rust kernel gives the same answers as TypeScript (`crates/rows/tests/parity.rs`), only faster.
// The engine library is written with the TypeScript solver: the engine reproduces it with that one by default.
const kernelChoice = last('kernel', ['record-channels', 'record-search', 'library', 'shapes', 'starts', 'gate', 'copies-ingame', 'campaign', 'verified', 'seams', 'copies', 'p1c'].includes(command ?? '') ? 'ts' : 'auto');
if (!['auto', 'ts', 'rust'].includes(kernelChoice)) throw new Error(`--kernel ${kernelChoice}: expected ts or rust`);
const channelKernel = kernelChoice === 'ts' ? undefined : loadChannelKernel();
if (kernelChoice === 'rust' && !channelKernel) throw new Error('No WASM channel kernel: run npm run rows:wasm');
if (channelKernel) useChannelBackend(kernelBackend(channelKernel));
const kernelName = channelKernel ? 'rust' : 'ts';

async function load(id: string) {
  // Two-level factory — if there is no whole placement or `--factory yes` was asked for (`chemical` has both).
  const wanted = last('factory', 'no') === 'yes';
  const factory = !values.has('file') && (wanted || !readPlacement(id)) ? readFactory(id) : undefined;
  if (wanted && !factory) throw new Error(`No stored factory for ${id}: run compose first`);
  if (factory) return (await composeFactory(splitId(id).scenario, catalog, factory.order, factory.mouth)).blueprint;
  const stored = values.has('file') ? JSON.parse(readFileSync(last('file', ''), 'utf8')) as StoredPlacement : readPlacement(id);
  if (!stored) throw new Error(`No stored placement for ${id}: run search first`);
  const { scenario, workshop } = splitId(id);
  const problem = await problemFor(scenario, catalog, stored.share, stored.orePorts, workshop);
  const { placement, routing } = rebuild(stored, problem, catalog);
  return emitBlueprint(problem, placement, routing, catalog, id, stored.reserves);
}

const range = (text: string) => {
  const [low, high = low] = text.split('-').map(Number) as [number, number?];
  return Array.from({ length: high - low + 1 }, (_, index) => low + index);
};

async function search(id: string) {
  const orePorts = Number(last('ore-ports', '1'));
  const share = last('share', 'yes') === 'yes';
  // Explicitly accepted false alarms (`tolerate.ts`): only if the supply covers the planned consumption.
  const allow = values.get('allow') ?? [];
  const { scenario, workshop } = splitId(id);
  const problem = await problemFor(scenario, catalog, share, orePorts, workshop);
  const reserves = reservesOf(id);
  const steps = Number(last('steps', '40000'));
  const group = Number(last('group', '4'));
  const joint = last('paths', 'greedy') === 'joint';
  const dropped = Number(last('dropped', String(DROPPED_TRACKS)));
  const passing = PASSING_SHARES[id];
  const deadline = performance.now() + Number(last('minutes', '60')) * 60_000;
  const stop = () => performance.now() > deadline;
  for (const seed of range(last('seed', '1'))) for (const rows of range(last('rows', '3-5'))) {
    if (stop()) {
      console.log(`${id}: time limit reached before rows ${rows} seed ${seed}`);
      return;
    }
    const started = performance.now();
    const defects = (placement: Placement, routing: Routing) => {
      try {
        const blueprint = emitBlueprint(problem, placement, routing, catalog, id, reserves);
        return splitErrors(createStampValidation().run(blueprint, catalog), problem.production, allow).errors.length;
      } catch (error) {
        if (error instanceof PoleError) return error.open;
        if (error instanceof EmitError) return 10;
        throw error;
      }
    };
    const options = { steps, minRows: rows, maxRows: rows, seed, group, stop, dropped, defects, ...(passing !== undefined && { passing }) };
    const given = values.has('from') ? JSON.parse(readFileSync(last('from', ''), 'utf8')) as StoredPlacement : undefined;
    const spatial = joint ? searchJoint(problem, reachOf(problem, catalog), options,
      given && { placement: unpackPlacement(given, problem), selection: unpackSelection(given.joint!, problem) }) : undefined;
    const found = spatial ?? searchPlacement(problem, reachOf(problem, catalog), options);
    const seconds = Number(((performance.now() - started) / 1000).toFixed(1));
    const { width, height, feasible, channels } = found.routing;
    const head = `${id} rows ${rows} seed ${seed}: ${width}x${height} = ${width * height}, tracks ${channels.map(({ solution }) => solution.tracks).join('/')}, ${seconds} s, kernel ${kernelName}, peak ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MB`;
    if (!feasible) {
      console.log(`${head} — blocked channels [${found.routing.blocked.join(', ')}], routed nets ${found.routing.nets.length}/${problem.nets.length}`);
      continue;
    }
    const base: Omit<StoredPlacement, 'refine' | 'area'> = {
      scenario: id, share, orePorts, ...(workshop === undefined && chainsOf(scenario.id).length && { chains: chainsOf(scenario.id) }), ...(passing !== undefined && { passing }),
      ...(reserves.length && { reserves }),
      search: { seed, rows, steps, group, seconds, ...(joint && { dropped }) }, placement: packPlacement(found.placement)
    };
    // Only what reproduces from the file into an error-free blueprint is written.
    const choices = Object.fromEntries(found.routing.nets.map(({ net, choice }) => [net, choice]));
    const replays: Array<Omit<StoredPlacement, 'area'>> = spatial ? [{ ...base, joint: packSelection(spatial.selection), refine: 0 }]
      : ([[0, true], [4, true], [4, false], [0, false]] as const).map(([refine, chosen]) => ({ ...base, ...(chosen && { choices }), refine }));
    const tried = replays.flatMap((replay) => {
      const stored: StoredPlacement = { ...replay, area: 0 };
      try {
        const { placement, routing } = rebuild(stored, problem, catalog);
        if (!routing.feasible) return [];
        const blueprint = emitBlueprint(problem, placement, routing, catalog, id, reserves);
        const { errors, accepted } = splitErrors(createStampValidation().run(blueprint, catalog), problem.production, allow);
        const codes = [...new Set(accepted.map(({ code }) => code))];
        return [{ stored: { ...stored, ...(codes.length && { allow: codes }), area: blueprint.width * blueprint.height }, errors: errors.map(({ code, message }) => `${code}: ${message}`) }];
      } catch (error) {
        return [{ stored, errors: [error instanceof Error ? error.message : String(error)] }];
      }
    }).sort((a, b) => Number(!!a.errors.length) - Number(!!b.errors.length) || a.stored.area - b.stored.area);
    const best = tried[0];
    if (!best || best.errors.length) {
      // A rejected one is kept for analysis: what exactly the validator did not like.
      writePlacement(best?.stored ?? { ...replays[0]!, area: 0 }, `${workRoot}/rejected/${id}-${rows}-${seed}.json`);
      console.log(`${head} — rejected: ${best?.errors.slice(0, 4).join(' | ') ?? 'not reproducible'}`);
      continue;
    }
    const known = readPlacement(id);
    const kept = !known || best.stored.area < known.area;
    if (kept) writePlacement(best.stored);
    // Not smaller than the recorded one but usable: another topology may behave better on the stand (`adopt`).
    else writePlacement(best.stored, `${workRoot}/valid/${id}-${rows}-${seed}.json`);
    console.log(`${head} — valid, ${best.stored.area} tiles${kept ? ', stored' : `, kept ${known!.area}`}`);
  }
}

const id = last('scenario', 'automation-pack-red-compact');
if (command === 'search') {
  try {
    const release = claimSearchSlot(Number(last('jobs', String(DEFAULT_JOBS))));
    try {
      await search(id);
    } finally {
      release();
    }
  } catch (error) {
    if (!(error instanceof SearchRefused)) throw error;
    console.error(error.message);
    process.exitCode = 2;
  }
}
else if (command === 'show') {
  const blueprint = await load(id);
  console.log(`${id}: ${blueprint.width}x${blueprint.height} = ${blueprint.width * blueprint.height}, ${blueprint.entities.length} entities`);
  console.log(renderGridToAscii(blueprint, catalog));
  const issues = createStampValidation().run(blueprint, catalog);
  console.log(`${issues.length} issues`);
  for (const { severity, code, message, tile } of issues) console.log(severity, code, message, tile ? `(${tile.tx}, ${tile.ty})` : '');
} else if (command === 'ingame') {
  const { passed, text } = await verifyInGame(id, await load(id), catalog, { warmupTicks: Number(last('warmup-ticks', String(DEFAULT_WARMUP_TICKS))) });
  console.log(text);
  process.exitCode = passed ? 0 : 1;
} else if (command === 'adopt') {
  // A placement the validator rejected before the construction changed is checked again and written if now usable.
  const blueprint = await load(id);
  const area = blueprint.width * blueprint.height;
  const file = JSON.parse(readFileSync(last('file', ''), 'utf8')) as StoredPlacement;
  const { scenario, workshop } = splitId(id);
  const { production } = await problemFor(scenario, catalog, file.share, file.orePorts, workshop);
  const { errors, accepted } = splitErrors(createStampValidation().run(blueprint, catalog), production, values.get('allow') ?? []);
  const codes = [...new Set(accepted.map(({ code }) => code))];
  const known = readPlacement(id);
  const kept = !errors.length && (!known || area < known.area);
  if (kept) writePlacement({ ...file, ...(codes.length && { allow: codes }), area });
  for (const { itemId, supply, demanded, planned } of accepted) console.log(`accepted: ${itemId} supply ${supply} of ${demanded} demanded, plan ${planned.toFixed(3)}/s`);
  console.log(`${id}: ${area} tiles, ${errors.length} errors${kept ? ', stored' : ''}`);
} else if (command === 'partition') {
  console.log(await comparePartition(splitId(id).scenario, catalog));
} else if (command === 'compose') {
  const started = performance.now();
  const mouth = last('mouth', '0') === '1' ? 1 : 0;
  const composed = await composeFactory(splitId(id).scenario, catalog, undefined, mouth);
  const seconds = (performance.now() - started) / 1000;
  const { blueprint, trunk, instances, limiters } = composed;
  const area = blueprint.width * blueprint.height;
  console.log(renderGridToAscii(blueprint, catalog));
  const issues = createStampValidation().run(blueprint, catalog);
  for (const { severity, code, message, tile } of issues) console.log(severity, code, message, tile ? `(${tile.tx}, ${tile.ty})` : '');
  const errors = issues.filter(({ severity }) => severity === 'error').length;
  const order = trunk.order.map((index) => `${instances[index]!.workshop}#${instances[index]!.copy}`);
  console.log(`${id}: ${blueprint.width}x${blueprint.height} = ${area}, trunk ${trunk.tracks} tracks, ${blueprint.entities.length} entities, ${errors} errors, ${seconds.toFixed(1)} s`);
  console.log(`order ${order.join(' ')}; limiters ${limiters.placed} placed, ${limiters.missed} missed: ${limiters.ports.join('; ') || '—'}`);
  const known = readFactory(id);
  if (!errors && (!known || area <= known.area)) {
    writeFactory({ scenario: id, order, area, tracks: trunk.tracks, ...(mouth && { mouth }) });
    console.log('stored');
  }
} else if (command === 'library') {
  const { ok, text } = await runLibrary(catalog, values.has('check'));
  console.log(text);
  process.exitCode = ok ? 0 : 1;
} else if (command === 'shapes') {
  const { ok, text } = await runShapes(catalog, values.has('check'), values.get('from') ?? [], Number(last('play', '0')));
  console.log(text);
  process.exitCode = ok ? 0 : 1;
} else if (command === 'starts') {
  // --search red:processing-unit=1.5 — first, new live search records.
  if (values.has('search')) for (const request of values.get('search')!) await searchStarts(request, catalog, console.log);
  else {
    const { ok, text } = await runStarts(catalog, values.has('check'));
    console.log(text);
    process.exitCode = ok ? 0 : 1;
  }
} else if (command === 'report') await report(values.get('scenario'), catalog);
else if (command === 'bench-channels') {
  const directory = fileURLToPath(new URL('../parity/', import.meta.url));
  const runs = Number(last('runs', '5'));
  const kernel = loadChannelKernel();
  if (!kernel) console.log('No WASM channel kernel (npm run rows:wasm): TypeScript only');
  const median = (times: number[]) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)]!;
  for (const name of readdirSync(directory).filter((file) => file.endsWith('.bin.gz')).sort()) {
    const events = parseRecording(gunzipSync(readFileSync(`${directory}/${name}`)));
    const measure = (create: () => ChannelBackend) => {
      const results = Array.from({ length: runs }, () => replayRecording(events, create));
      return { ms: median(results.map(({ ms }) => ms)), mismatches: Math.max(...results.map(({ mismatches }) => mismatches)), solves: results[0]!.solves };
    };
    const ts = measure(() => new ChannelSolver());
    const rust = kernel && measure(kernelBackend(kernel));
    console.log(`${name}: ${ts.solves} problems; TypeScript ${ts.ms.toFixed(0)} ms (${ts.mismatches} mismatches)${rust
      ? `; WASM ${rust.ms.toFixed(0)} ms (${rust.mismatches} mismatches), ×${(ts.ms / rust.ms).toFixed(2)}` : ''}`);
  }
} else if (command === 'record-channels') {
  // Short search without polishing on the TypeScript solver; each of its calls goes into the recording for `cargo test`.
  const recorder = new ChannelRecorder();
  useChannelBackend(recorder.backend());
  const { scenario, workshop } = splitId(id);
  const problem = await problemFor(scenario, catalog, last('share', 'yes') === 'yes', Number(last('ore-ports', '1')), workshop);
  const rows = Number(last('rows', '4'));
  const options = { steps: Number(last('steps', '3000')), minRows: rows, maxRows: rows, seed: Number(last('seed', '1')), group: Number(last('group', '4')), dropped: Number(last('dropped', String(DROPPED_TRACKS))) };
  const found = last('paths', 'greedy') === 'joint' ? searchJoint(problem, reachOf(problem, catalog), options) : searchPlacement(problem, reachOf(problem, catalog), options);
  const file = fileURLToPath(new URL(`../parity/${id}.bin.gz`, import.meta.url));
  mkdirSync(fileURLToPath(new URL('../parity/', import.meta.url)), { recursive: true });
  const packed = gzipSync(recorder.bytes(), { level: 9 });
  writeFileSync(file, packed);
  console.log(`${id}: ${recorder.solves} channel problems (${found.channelProblems} solved by the search), ${(packed.length / 1024).toFixed(0)} KiB`);
}
else if (command === 'record-search') {
  for (const item of [...SEARCH_CASES, ...BEACON_CASES]) {
    if (!new RegExp(last('only', '')).test(item.id)) continue;
    const record = await recordSearch(item, catalog);
    const flawed = record.states.filter(({ flaws }) => flaws).length;
    console.log(`${item.id}: ${record.states.length} layouts (${record.states.filter(({ feasible }) => feasible).length} feasible, ${flawed} with flaws), ${record.searches.length} searches, ${(writeSearchRecord(record) / 1024).toFixed(0)} KiB`);
  }
} else if (command === 'kernel-search') {
  const number = (name: string, fallback: number) => Number(last(name, String(fallback)));
  await runKernelSearch(id, catalog, {
    rows: last('rows', '5'), seeds: last('seeds', '1-32'), threads: number('threads', 6), minutes: number('minutes', 5), allow: values.get('allow') ?? [],
    share: last('share', 'yes') === 'yes', orePorts: number('ore-ports', 1),
    options: { steps: number('steps', 150_000), group: number('group', 4), dropped: number('dropped', 25), flaw: number('flaw', FLAW_TRACKS), gap: number('gap', 2), span: number('span', 0), repair: number('repair', 8), polish: number('polish', 100_000) }
  });
}
else if (command === 'gate') {
  const { summary } = await runGate(catalog, { refresh: values.has('refresh-baseline'), only: values.get('only'), jobs: Number(last('jobs', '6')) });
  process.exitCode = summary.uncoded ? 1 : 0;
} else if (command === 'copies-ingame') {
  // Gate stand case or any hit of set H: plan and gate assembly, relabeling, planned supply.
  const context = await gateContext(catalog);
  const name = last('case', '') || last('request', '');
  const cases = name === 'all' ? STAND_CASES : [standCase(name)];
  const dry = last('dry', 'no') === 'yes';
  let failed = 0;
  for (const entry of cases) {
    const { plan, built, blueprint, sha, levels } = await buildCase(entry, context);
    const errors = createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error');
    console.log(`${entry.id}: ${entry.title}; ${blueprint.width}x${blueprint.height}, ${blueprint.entities.length} entities, copies ${built.copies.length}, `
      + `levels ${levels.map((level) => level.toFixed(3)).join(' ')}, sha ${sha.slice(0, 8)}, ${errors.length} errors; class ${shapeOf(plan, built).shapeClass}`);
    if (errors.length) {
      failed++;
      for (const { code, message } of errors.slice(0, 5)) console.log(`  ${code}: ${message}`);
      continue;
    }
    if (dry) continue;
    const started = performance.now();
    const { passed, text } = await verifyInGame(`gate-${entry.id}`, blueprint, catalog,
      { warmupTicks: Number(last('warmup-ticks', String(DEFAULT_WARMUP_TICKS))), modes: { plannedSupply: true } });
    console.log(text);
    console.log(`${entry.id}: ${passed ? 'OK' : 'FAILED'} in ${((performance.now() - started) / 60_000).toFixed(1)} min of wall clock`);
    if (!passed) failed++;
  }
  process.exitCode = failed ? 1 : 0;
} else if (command === 'campaign') {
  const set = values.get('set')?.at(-1);
  if (set !== undefined && set !== 'p1b' && set !== 'p1c') throw new Error(`--set ${set}: only p1b and p1c are known`);
  const dry = last('dry', 'no') === 'yes';
  let custom: { matrix: { shapes: []; runs: CampaignRun[]; problems: string[] }; text: string } | undefined;
  if (set === 'p1b') {
    const matrix = await p1bMatrix(catalog);
    custom = { matrix: { shapes: [], runs: matrix.runs, problems: matrix.problems }, text: formatP1b(matrix) };
  } else if (set === 'p1c') {
    // The game runs only when the whole dry run passes: the same matrix, predictions in git byte for byte, all
    // checks without the game.
    const { ok, text, plan: { matrix } } = await runP1cDry(catalog, { write: false });
    if (!dry && !ok) throw new Error(`p1c: the dry run does not hold, no game runs:\n${text}`);
    custom = { matrix: { shapes: [], runs: matrix.runs, problems: matrix.problems }, text: formatP1c(matrix) };
  }
  const { failed } = await runCampaign(catalog, {
    jobs: Number(last('jobs', '4')), only: values.get('only')?.at(-1), dry, control: last('control', 'no') === 'yes',
    out: last('out', set ?? (last('control', 'no') === 'yes' ? 'campaign-control' : 'campaign'))
  }, custom);
  process.exitCode = failed ? 1 : 0;
} else if (command === 'verified') {
  const { ok, text } = await runVerified(catalog, { out: last('out', 'campaign'), check: values.has('check') });
  console.log(text);
  process.exitCode = ok ? 0 : 1;
} else if (command === 'seams') {
  const { ok, text } = await runSeams({ check: values.has('check'), dir: values.get('dir')?.at(-1) });
  console.log(text);
  process.exitCode = ok ? 0 : 1;
} else if (command === 'copies') {
  const { ok, text } = await runIndependence(catalog, { dir: values.get('dir')?.at(-1), control: last('control', 'no') === 'yes', set: values.get('set')?.at(-1), detail: last('detail', 'no') === 'yes' });
  console.log(text);
  process.exitCode = ok ? 0 : 1;
} else if (command === 'p1c') {
  const { ok, text } = last('dry', 'no') === 'yes'
    ? await runP1cDry(catalog, { write: last('write', 'no') === 'yes' }, (line) => console.log(line))
    : await runP1cJudge(catalog, { detail: last('detail', 'no') === 'yes', dir: values.get('dir')?.at(-1) });
  console.log(text);
  process.exitCode = ok ? 0 : 1;
} else if (command === 'rejudge') console.log(formatRejudge(rejudgeDirs(values.get('dir') ?? [], catalog)));
else console.log(HELP);
