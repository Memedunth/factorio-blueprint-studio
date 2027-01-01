import { BlueprintCodec, decodeBlueprintJson, plainWords } from '@fbs/engine';
import { describe, expect, it } from 'vitest';
import { loadGameCatalog } from '../../apps/web/src/catalog/gameDataId';
import type { FactoryKindId, KindSuccess } from '../../apps/web/src/kinds/contract';
import { kindEngines } from '../../apps/web/src/kinds/registry';
import { controlRailRequest } from '../../apps/web/src/kinds/rail/request';

/** The names that a player finds in the blueprint library after every kind of request but a belt factory (`player-names.test.ts`). */
const codec = new BlueprintCodec();
async function build(kind: FactoryKindId, change: Record<string, unknown> = {}): Promise<KindSuccess> {
  const engine = await kindEngines[kind]!();
  const request = { ...engine.defaultRequest(await loadGameCatalog('base')) as object, ...change };
  const result = await engine.run(request, await loadGameCatalog(engine.gameData?.(request) ?? 'base'));
  if (result.kind === 'failure') throw new Error(result.message ?? result.issues.map(({ message }) => message).join('; '));
  return result;
}

const spaceAge = { gameData: 'space-age' } as const;
const kinds: ReadonlyArray<readonly [FactoryKindId, Record<string, unknown>, label: string, lines: ReadonlyArray<string | RegExp>]> = [
  ['balancer', { inputs: 3, outputs: 2, beltTier: 'red' }, 'Balancer 3 to 2, red belts', []],
  ['balancer', { anyFlow: true }, 'Balancer 4 to 4, yellow belts, full throughput', []],
  ['mall', { items: [{ itemId: 'pipe', stacks: 1 }, { itemId: 'iron-chest', stacks: 1 }] }, 'Mall: Pipe and 1 more', [/^Bring: at most iron plate [\d.]+\/s$/, 'Get: 2 kinds of items, each in its own chest']],
  ['mall', { items: [{ itemId: 'pipe', stacks: 1 }] }, 'Mall: Pipe', [/^Bring: at most iron plate [\d.]+\/s$/, 'Get: pipe']],
  ['mining', { resourceId: 'iron-ore', ratePerSecond: 7.5 }, 'Iron ore mining 7.5/s', ['Get: iron ore 7.5/s']],
  ['mining', { resourceId: 'uranium-ore', ratePerSecond: 2 }, 'Uranium ore mining 2/s', [/^Bring: sulfuric acid [\d.]+\/s$/, 'Get: uranium ore 2/s']],
  ['mining', { resourceId: 'crude-oil', wellCount: 2, yieldPercent: 100 }, 'Crude oil wells 20/s', ['Get: crude oil 20/s']],
  ['power', { plant: 'steam', powerMW: 10 }, 'Steam power 10 MW', [/^Bring: coal [\d.]+\/s$/, 'Get: 10 MW']],
  ['power', { plant: 'solar', powerMW: 1 }, 'Solar power 1 MW', ['Get: 1 MW']],
  ['power', { plant: 'solar', powerMW: 1, ...spaceAge, surfaceId: 'vulcanus' }, 'Solar power 1 MW on Vulcanus', ['Get: 1 MW']],
  ['power', { plant: 'nuclear', powerMW: 20 }, 'Nuclear power 20 MW, 1×1 reactors', [/^Bring: uranium fuel cell [\d.]+\/min$/, /^Get: 20 MW; also take away: depleted uranium fuel cell [\d.]+\/min$/]],
  ['power', { plant: 'acid', powerMW: 5, ...spaceAge, surfaceId: 'vulcanus' }, 'Steam power 5 MW from acid neutralisation', [/^Bring: sulfuric acid [\d.]+\/s, calcite [\d.]+\/\w+$/, 'Get: 5 MW']],
  ['robots', { targets: [{ itemId: 'electronic-circuit', ratePerSecond: 2 }, { itemId: 'iron-gear-wheel', ratePerSecond: 1 }] }, 'Electronic circuit 2/s and iron gear wheel 1/s by robots',
    [/^Bring: iron ore 4\/s, copper ore 3\/s, coal [\d.]+\/s$/, 'Get: electronic circuit 2/s, iron gear wheel 1/s']],
  ['ship', {}, 'Ship Nauvis-Vulcanus, 160 km/s, 4 cargo bays', []]
];

describe('names of the other kinds', () => {
  it.each(kinds)('%s %j: %s', { timeout: 60_000 }, async (kind, change, label, lines) => {
    const { blueprintString } = await build(kind, change);
    const { blueprint } = codec.decode(blueprintString);
    expect(blueprint.label).toBe(label);
    const description = blueprint.description?.split('\n') ?? [];
    for (const [index, line] of lines.entries()) expect(description[index]).toEqual(typeof line === 'string' ? line : expect.stringMatching(line));
    if (!lines.length) expect(description.filter((line) => /^(Bring|Get|Take away):/.test(line))).toEqual([]);
    // No internal name is left anywhere in it: "30 × electric mining drill".
    expect(plainWords(description.join('\n'), await loadGameCatalog('space-age'))).toBe(description.join('\n'));
  });

  it('city blocks: the field, its blocks and its trains, while the stops keep the names the trains go by', { timeout: 120_000 }, async () => {
    const { blueprintString, parts, pages } = await build('rail', { targets: undefined, ...controlRailRequest() });
    const labels = (text: string) => codec.decodeBook(text).blueprint_book.blueprints.map(({ blueprint }) => blueprint.label);
    const title = (text: string) => (decodeBlueprintJson(text) as { blueprint_book: { label: string } }).blueprint_book.label;
    const trains = ['Train 1: Copper plate', 'Train 2: Electronic circuit', 'Train 3: Iron plate'];
    expect(title(blueprintString)).toBe('Electronic circuit 10/s in city blocks');
    expect(labels(blueprintString)).toEqual(['Field: Electronic circuit 10/s', ...trains]);
    const [field, train] = codec.decodeBook(blueprintString).blueprint_book.blueprints.map(({ blueprint }) => blueprint);
    expect(field!.description).toBe('Bring: copper plate 15/s, iron plate 10/s, coal for the trains\nGet: electronic circuit 10/s');
    const stops = field!.entities.flatMap(({ station }) => station ?? []);
    expect(stops).toContain('Workshop EC electronic-circuit load');
    for (const { station } of train!.schedules!.flatMap(({ schedule }) => schedule?.records ?? [])) expect(stops).toContain(station);
    expect(pages.map(({ cargo }) => cargo)).toEqual([undefined, 'copper-plate', 'electronic-circuit', 'iron-plate']);

    expect(title(parts!.blueprintString)).toBe('Electronic circuit 10/s in city blocks, block by block');
    expect(labels(parts!.blueprintString)).toEqual(['Block 1: Electronic circuit', ...[2, 3, 4].map((index) => `Block ${index}: Stops outside`), 'Block 5: Fuel depot', 'Block 6: Roads', ...trains]);
    const flows = codec.decodeBook(parts!.blueprintString).blueprint_book.blueprints.flatMap(({ blueprint }) => blueprint.description?.startsWith('Place at') ? [] : blueprint.description?.split('\n')[0] ?? []);
    expect(flows.sort()).toEqual(['Bring: coal for the trains', 'Bring: copper plate 15/s', 'Bring: iron plate 10/s', 'Get: electronic circuit 10/s']);
  });
});

it('says an ID of the game in words and leaves other words alone', async () => {
  const catalog = await loadGameCatalog('space-age');
  expect(plainWords('30 × electric-mining-drill, uranium-235, speed-module-3 in the day-night cycle, fluoroketone-cooling', catalog))
    .toBe('30 × electric mining drill, uranium-235, speed module 3 in the day-night cycle, fluoroketone cooling');
});
