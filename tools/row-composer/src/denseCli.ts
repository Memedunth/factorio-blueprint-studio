import { VanillaCatalog } from '@fbs/data';
import { useChannelBackend } from '../../../packages/engine/src/rows/channel.js';
import { kernelBackend, loadChannelKernel } from './channelKernel.js';
import { denseEntry, denseIds, readDense } from './dense.js';
import type { DenseFactory, DenseOptions } from './dense.js';
import { denseWork, searchDense } from './denseSearch.js';
import { standDense } from './denseStand.js';

const HELP = `Dense factories of the row library.

  npm run rows:dense -- search yellow:battery=1 …   search for each request; candidate goes to tools/row-composer/.work/dense/;
                                                    yellow:battery=1@plates — from ready plates and brick;
                                                    plain:battery=1 — red belts without modules
      --budget 12000000   search moves per run (12M is 1–2 min)
      --steps 8000,24000  seed lengths, each one a separate run
      --copies 1          how many identical factories to compose from, several numbers — several runs
      --effort 3          share of steps of the last arrangement
      --ratio 4           largest aspect ratio
  npm run rows:dense -- stand [<id>…]               candidates in the game; those that met the plan go to candidates/dense/
      --games 2  --warmup 24000  --measure 600  --minutes 9   (warm-up and measurement in game seconds, limit in wall-clock minutes)
  npm run rows:dense -- list                        recorded factories`;

const [command, ...rest] = process.argv.slice(2).filter((arg) => arg !== '--');
const values = new Map<string, string>();
const names: string[] = [];
for (let index = 0; index < rest.length; index++) {
  if (rest[index]!.startsWith('--')) values.set(rest[index]!.slice(2), rest[++index] ?? '');
  else names.push(rest[index]!);
}
const number = (name: string, fallback: number) => Number(values.get(name) ?? fallback);
const log = (line: string) => console.log(line);
const catalog = new VanillaCatalog();
const kernel = loadChannelKernel();
if (kernel) useChannelBackend(kernelBackend(kernel));

function requestOf(text: string): DenseFactory['request'] {
  const [, options, itemId, rate, supplied] = /^(red|yellow|plain):([\w-]+)=([\d.]+)(@plates)?$/.exec(text) ?? [];
  if (!options || !itemId || !(Number(rate) > 0)) throw new Error(`Expected red|yellow|plain:<item>=<rate per second>[@plates], got ${text}`);
  return { itemId, ratePerSecond: Number(rate), options: options as DenseOptions, ...(supplied && { supplied: 'plates' as const }) };
}

/** `dense-battery1-yellow`: request name without the words every set has. */
const idOf = ({ itemId, ratePerSecond, options, supplied }: DenseFactory['request']) => `dense-${itemId.replace(/-science-pack$/, '')}${ratePerSecond}-${options}${supplied ? `-${supplied}` : ''}`;

if (command === 'search') {
  for (const request of names.map(requestOf)) {
    const found = await searchDense(idOf(request), request, catalog, {
      budget: number('budget', 12_000_000), steps: (values.get('steps') ?? '8000,24000').split(',').map(Number), copies: (values.get('copies') ?? '1').split(',').map(Number), effort: number('effort', 3), maxRatio: number('ratio', 4), log
    });
    log(found ? found.text : `${idOf(request)}: no factory found`);
  }
} else if (command === 'stand') {
  const ids = names.length ? names : denseIds(denseWork);
  process.exitCode = await standDense(ids, catalog, {
    games: number('games', 2), warmup: number('warmup', 24_000), measure: number('measure', 600), minutes: number('minutes', 9), date: new Date().toISOString().slice(0, 10), log
  }) ? 0 : 1;
} else if (command === 'list') {
  for (const id of denseIds()) {
    const { expect } = await denseEntry(id, catalog);
    const { stand } = readDense(id);
    log(`${id}: ${expect.width}x${expect.height} = ${expect.width * expect.height}, ${expect.entities} entities, ${stand ? `${(100 * stand.measured / stand.planned).toFixed(1)} % of plan` : 'not played'}`);
  }
} else log(HELP);
