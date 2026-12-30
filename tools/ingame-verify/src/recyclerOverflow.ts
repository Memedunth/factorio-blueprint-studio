import { readFileSync } from 'node:fs';
import path from 'node:path';
import { RESULT_FILE } from './factorio.js';
import { buildJob, jobToLuaModule, RESEARCH_PRESETS, toLua } from './job.js';
import { compareScenario, type GameResult } from './report.js';
import { onPlanet, plan, spaceAgeCatalog, TOLERANCE } from './spaceAgeMeasure.js';
import { PLANET_FILE, runSpaceAgeGame } from './spaceAgeStand.js';

/** Import the same page three times. No loader at a closed port, so the real belt backs up. */
export async function measureRecyclerOverflow() {
  const catalog = await spaceAgeCatalog();
  const { artifact, nodes } = await plan({
    targets: [{ itemId: 'holmium-ore', ratePerSecond: 0.075 }],
    options: { gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId: 'fulgora' }
  });
  const block = artifact.blocks.find(({ blockId }) => blockId === 'scrap-recycling')!;
  const seconds = 3600;
  const timing = { warmupTicks: 18000, maxWarmupTicks: 18000, measureTicks: seconds * 60, sampleTicks: 60,
    windowTicks: 1800, settleWindows: 5, settleTolerance: 0.01 };
  const job = buildJob({ mode: 'compact-factory', blueprintString: block.blueprintString, blocks: [block] }, nodes,
    timing, RESEARCH_PRESETS['engine-model'], RESULT_FILE, true, undefined, { plannedSupply: true });
  const page = job.blueprints[0]!;
  job.blueprints = ['holmium-only', 'all-open', 'all-closed'].map((id) => ({
    ...page, id, ports: page.ports.filter((port) => port.direction === 'in' || id === 'all-open'
      || (id === 'holmium-only' && port.resource === 'holmium-ore'))
  }));
  const name = 'recycler-overflow';
  const { files } = await runSpaceAgeGame({
    name, lua: 'planet.lua', jobLua: jobToLuaModule(job), copies: { 'stand_control.lua': 'control.lua' },
    files: { 'planet_job.lua': `return ${toLua({ planet: 'fulgora', outputFile: PLANET_FILE, count_buffers: true })}\n` },
    maxTicks: timing.maxWarmupTicks + timing.measureTicks + 600, timeoutMs: 30 * 60_000
  });
  const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as GameResult;
  const report = compareScenario({ id: name, label: name }, job, raw, TOLERANCE, catalog);
  if (report.fatal) throw new Error(report.fatal);
  const planet = JSON.parse(readFileSync(path.join(path.dirname(files.resultFile), 'planet.json'), 'utf8')) as {
    surfaces: Array<{ name: string; mode: string; planet?: string; properties?: Record<string, number> }>;
    samples: Array<{ surfaces: Record<string, { buffered: number }> }>;
  };
  return report.blueprints.map(({ id, buildProblems, ports }, index) => {
    const failures = [...buildProblems];
    const surface = `fbs-${index + 1}`;
    if (!onPlanet(planet.surfaces.find(({ name }) => name === surface), 'fulgora', catalog)) failures.push('wrong planet');
    const inventory = planet.samples.slice(timing.warmupTicks / timing.windowTicks).map(({ surfaces }) => surfaces[surface]!.buffered);
    const peak = Math.max(...inventory);
    // Bursts can exceed one stack. Require all return chests to empty simultaneously in BOTH halves.
    const middle = Math.floor(inventory.length / 2);
    const emptySamples = [inventory.slice(0, middle), inventory.slice(middle)].map((half) => half.filter((n) => n === 0).length);
    if (emptySamples.includes(0)) failures.push('return chests never drained in one half');
    const incoming = ports.find(({ port }) => port.direction === 'in')!;
    const scrap = incoming.actual;
    const fractions = ports.filter(({ port }) => port.direction === 'out');
    if (fractions.length !== (id === 'all-open' ? 12 : id === 'all-closed' ? 0 : 1)) failures.push('unexpected port count');
    if (ports.some((row) => row.error || Object.keys(row.foreign).length)) failures.push('port error or mixed output');
    if (Math.min(incoming.firstHalf, incoming.secondHalf) < incoming.port.ratePerSecond * (1 - TOLERANCE)) failures.push('scrap backed up');
    // Fractional results of scrap are Bernoulli draws. Check a four-sigma band over the whole run.
    const products = fractions.map(({ port, actual }) => {
      const probability = port.ratePerSecond / incoming.port.ratePerSecond;
      const expected = scrap * probability;
      const sigma = Math.sqrt(expected * (1 - probability) / seconds);
      if (!actual || Math.abs(actual - expected) > 4 * sigma) failures.push(port.resource);
      return { item: port.resource, expected, actual };
    });
    return { id, scrap, finalHalf: incoming.secondHalf, peak, emptySamples, end: inventory.at(-1), products, failures };
  });
}
