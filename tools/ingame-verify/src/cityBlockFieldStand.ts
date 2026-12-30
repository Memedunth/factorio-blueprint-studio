import { BLOCK_SHAPES, CROSSING_KINDS, catalogWithImports, isElevatedCrossing, planAndBuildDense, type CityBlockNetworkRequest, type DenseBuildRequest } from '@fbs/engine';
import { VanillaCatalog, loadSpaceAgeCatalog } from '@fbs/data';
import { finishes } from '../../../apps/web/src/kinds/rail/finishes';
import { findRailPreset } from '../../../apps/web/src/kinds/rail/presets';
import { railFinishes } from '../../../apps/web/src/kinds/rail/request';
import { PHYSICS, STACK_SIZES, logTimes, measureLoggedNetwork, networkSha } from './cityBlockNetworkStand.js';
import { loggedPlan } from './multiConsumerVerdict.js';

/**
 * A city-block field exactly as the site builds it from targets (`planAndBuildDense`), in the game: with overpasses and
 * a given block size.
 *
 *   FBS_GAME_SLOTS=6 npx vite-node tools/ingame-verify/src/cityBlockFieldStand.ts -- <item>=<per second>… \
 *     [--crossing overpass] [--shape square | --size 142x76] [--finish paved] [--dry | --trace[=minutes]] [--window <minutes>] [--warmup <minutes>]
 *
 * Verdict and result files as in `multiConsumer.ts`, folder `.work/city-block-field/`. Crossings come from `CROSSING_KINDS`,
 * block shape from `BLOCK_SHAPES`; bridge kinds enable the Space Age catalog on Nauvis. `--finish` takes the site's (`railFinishes`).
 */
const args = process.argv.slice(2).filter((arg) => arg !== '--');
const flag = (name: string) => args.includes(name);
const text = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const minutes = (name: string) => text(name) === undefined ? undefined : Number(text(name));
const targets = args.flatMap((arg) => {
  const found = /^([a-z0-9-]+)=([\d.]+)$/.exec(arg);
  return found && !arg.startsWith('--') ? [{ itemId: found[1]!, ratePerSecond: Number(found[2]) }] : [];
});
if (!targets.length) throw new Error('Expected targets like logistic-science-pack=1');
const size = /^(\d+)x(\d+)$/.exec(text('--size') ?? '');
const crossing = CROSSING_KINDS.find((kind) => kind === (text('--crossing') ?? 'compact'));
const shape = BLOCK_SHAPES.find((name) => name === (text('--shape') ?? 'dense'));
const finish = flag('--finish') ? railFinishes.find((name) => name === text('--finish')) : undefined;
if (flag('--finish') && !finish) throw new Error(`Expected --finish ${railFinishes.join(' | ')}`);
const known = /^--(crossing|shape|size|finish|dry|trace(=\d+)?|window|warmup)$/;
const stray = args.find((arg) => arg.startsWith('--') && !known.test(arg));
if (stray) throw new Error(`Unknown option ${stray}; a value follows its option after a space`);
if (flag('--size') && !size) throw new Error('Expected --size WIDTHxHEIGHT, for example 100x100');
if (!crossing || !shape) throw new Error(`Expected --crossing ${CROSSING_KINDS.join(' | ')} and --shape ${BLOCK_SHAPES.join(' | ')}`);
const trace = args.find((arg) => arg.startsWith('--trace'));

const preset = findRailPreset('rhd-100-1-1')!;
const { furnaceTier, assemblerTier, outputMode } = preset.options;
const spaceAge = isElevatedCrossing(crossing) ? await loadSpaceAgeCatalog() : undefined;
const catalog = spaceAge ? catalogWithImports(spaceAge, spaceAge.getSurface('nauvis')!) : new VanillaCatalog();
const request: DenseBuildRequest = {
  targets, options: { gameVersion: preset.options.gameVersion, beltTier: 'yellow', furnaceTier, assemblerTier, outputMode },
  cell: { ...preset.cell, ...(crossing !== 'compact' && { crossing }) }, physics: PHYSICS, stackSizes: STACK_SIZES, policy: preset.policy,
  ...(finish && { finish: finishes[finish] }), ...(shape !== 'dense' && { shape }), ...(size && { sizes: [{ pitch: Number(size[1]), height: Number(size[2]) }] })
};
const { plan: planned, network, issues, dense } = await planAndBuildDense(catalog, request);
if (!network) throw new Error(issues.filter(({ severity }) => severity === 'error').map(({ code, message }) => `${code}: ${message}`).join('\n'));
const plan = loggedPlan({ modules: planned.modules, links: planned.links } as unknown as CityBlockNetworkRequest & { modules: typeof planned.modules }, network, targets.map(({ itemId, ratePerSecond }) => [itemId, ratePerSecond] as const), true);
const { pitch, height } = network.modules[0]!.module.cell.options;
const id = `${targets.map(({ itemId, ratePerSecond }) => `${itemId}-${ratePerSecond}`).join('-')}-${pitch}x${height}${crossing === 'compact' ? '' : `-${crossing}`}${shape === 'dense' ? '' : `-${shape}`}${finish ? `-${finish}` : ''}`;
const { blueprint, balance } = network;
console.log(`[${id}] dense ${dense}, ${balance.trains} trains, field ${blueprint.width}x${blueprint.height} (${blueprint.width * blueprint.height} tiles), ${blueprint.entities.length} entities, ${blueprint.rails!.length} rails, sha ${networkSha(network)}`);
if (!flag('--dry')) {
  const windowMinutes = minutes('--window');
  const mode = trace ? 'trace' as const : 'full' as const;
  const times = logTimes(plan, { ...(windowMinutes !== undefined && { windowMinutes }), warmupMinutes: minutes('--warmup') ?? 45 });
  const { verdict } = await measureLoggedNetwork({
    id, name: 'site field', mode, network, plan, times, dir: 'city-block-field', file: `${id}-${mode}${windowMinutes === undefined ? '' : `-${windowMinutes}`}`,
    ...(trace?.includes('=') && { traceMinutes: Number(trace.split('=')[1]) }), timeoutMs: 3_600_000
  });
  process.exitCode = { PASS: 0, PASS_WAITS: 2, FAIL: 1 }[verdict.verdict];
}
