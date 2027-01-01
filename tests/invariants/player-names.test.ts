import { loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, decodeBlueprintJson, EngineOrchestrator, engineString, flowLines, namedArtifact, nameOfId, productWords, rateWords, seedLines, shortNumber
} from '@fbs/engine';
import { HighsProductionSolver } from '@fbs/solver-highs';
import type { ExportArtifact, IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { describe, expect, it } from 'vitest';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const request = (targets: ReadonlyArray<readonly [string, number]>, layoutMode?: ProductionIntent['layoutMode'], options: Partial<ProductionIntent['options']> = {}): ProductionIntent => ({
  targets: targets.map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), ...(layoutMode && { layoutMode }),
  options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book', ...options }
});
const build = async (intent: ProductionIntent, data: IGameDataCatalog = catalog, options: ConstructorParameters<typeof EngineOrchestrator>[0] = {}) =>
  (await new EngineOrchestrator(options).run(intent, data)).artifact;
/** Names as they stand in the game: of the book and its pages, or of the blueprint alone. */
function namesIn(text: string) {
  const json = decodeBlueprintJson(text) as { blueprint_book?: { label: string } };
  const pages = json.blueprint_book ? codec.decodeBook(text).blueprint_book.blueprints.map(({ blueprint }) => blueprint) : [codec.decode(text).blueprint];
  return { book: json.blueprint_book?.label, labels: pages.map(({ label }) => label), lines: pages.map(({ description = '' }) => description.split('\n')) };
}
/** Everything of a string but its names. */
function unnamed(text: string): unknown {
  return JSON.parse(JSON.stringify(decodeBlueprintJson(text), (key, value: unknown) => (key === 'label' || key === 'description' ? undefined : value)));
}

describe('words of a name', () => {
  it('come from the ID', () => {
    expect(['electronic-circuit', 'speed-module-3', 'uranium-235', 'nutrients-from-bioflux'].map(nameOfId))
      .toEqual(['Electronic circuit', 'Speed module 3', 'Uranium-235', 'Nutrients from bioflux']);
  });

  it('round rates so that they can be read', () => {
    expect([5, 7.5, 1 / 3, 20.512, 1234.5, 0.1, 0.09999999, 1 / 30, 1 / 60, 0.0001].map(rateWords))
      .toEqual(['5/s', '7.5/s', '0.333/s', '20.5/s', '1235/s', '0.1/s', '0.1/s', '2/min', '1/min', '0.36/h']);
    expect(shortNumber(99.96)).toBe('100');
  });

  it('join products briefly', () => {
    const flow = (itemId: string, ratePerSec: number) => ({ itemId, ratePerSec });
    expect(productWords([])).toBe('');
    expect(productWords([flow('sulfur', 1)])).toBe('Sulfur 1/s');
    expect(productWords([flow('speed-module-3', 2)])).toBe('Speed module 3 at 2/s');
    expect(productWords([flow('sulfur', 1), flow('plastic-bar', 2)])).toBe('Sulfur 1/s and plastic bar 2/s');
    expect(productWords([flow('electromagnetic-science-pack', 0.75), flow('electromagnetic-plant', 0.01)])).toBe('Electromagnetic science pack 0.75/s and 1 more');
    expect(productWords(['automation', 'logistic', 'military'].map((pack) => flow(`${pack}-science-pack`, 1)))).toBe('Automation science pack 1/s and 2 more');
  });

  it('say nothing where nothing comes in or goes out', () => {
    expect(flowLines({})).toEqual([]);
    expect(flowLines({ bring: [], surplus: [{ itemId: 'stone', ratePerSec: 0.2 }] })).toEqual(['Take away: stone 0.2/s']);
    expect(flowLines({ get: '20 MW' })).toEqual(['Get: 20 MW']);
  });

  it('stay short and plain for every item of both games', async () => {
    for (const { dataset } of [catalog, await loadSpaceAgeCatalog()]) {
      const ids = [...dataset.items, ...dataset.fluids].map(({ id }) => id);
      const longest = ids.map((id) => productWords([{ itemId: id, ratePerSec: 12.345 }, { itemId: id, ratePerSec: 12.345 }])).sort((a, b) => b.length - a.length)[0]!;
      expect(longest.length, longest).toBeLessThanOrEqual(60);
      for (const id of ids) expect(nameOfId(id)).toMatch(/^[A-Z][\w -]*$/);
    }
  });
});

describe('names of factories', () => {
  it('of one blueprint: what was asked for, and only the main bus says what it is', async () => {
    const compact = await build(request([['electronic-circuit', 2.5]], 'compact-factory'));
    expect(namesIn(compact.blueprintString)).toEqual({
      book: undefined, labels: ['Electronic circuit 2.5/s'], lines: [['Bring: copper ore 3.75/s, iron ore 2.5/s, coal 0.225/s', 'Get: electronic circuit 2.5/s']]
    });
    expect(compact.blocks[0]!.label).toBe('Electronic circuit 2.5/s');
    const bus = await build(request([['automation-science-pack', 0.5], ['logistic-science-pack', 0.5], ['iron-gear-wheel', 1]], 'main-bus'));
    const { labels: [label], lines: [[bring, get, note]] } = namesIn(bus.blueprintString) as { labels: string[]; lines: [string[]] };
    expect(label).toBe('Automation science pack 0.5/s and 2 more on a main bus');
    expect(bring).toMatch(/^Bring: iron ore [\d.]+\/s, copper ore [\d.]+\/s, coal [\d.]+\/\w+$/);
    expect(get).toBe('Get: iron gear wheel 1/s, automation science pack 0.5/s, logistic science pack 0.5/s');
    // Notes of the engine stay where they were, below.
    expect(note).toBe(bus.blocks[0]!.spatial.description?.split('\n')[0]);
  });

  it('of a book of workshops: each by what it makes, a recipe with several products by itself too', async () => {
    const { blueprintString, blocks } = await build(request([['plastic-bar', 2], ['research', 0.05]]));
    const { book, labels, lines } = namesIn(blueprintString);
    expect(book).toBe(`Plastic bar 2/s and research 3/min in ${blocks.length} workshops`);
    expect(labels).toContain('Research 3/min');
    expect(labels).toContain('Automation science pack 3/min');
    expect(labels.find((label) => label?.startsWith('Advanced oil processing'))).toMatch(/^Advanced oil processing: Petroleum gas [\d.]+\/s and 2 more$/);
    // Two recipes give gas here: then the product alone does not say which workshop it is.
    expect(labels.filter((label) => label?.includes('cracking')).map((label) => label!.replace(/[\d.]+/, '#'))).toEqual(['Heavy oil cracking: Light oil #/s', 'Light oil cracking: Petroleum gas #/s']);
    expect(new Set(labels).size).toBe(labels.length);
    for (const [index, [first]] of lines.entries()) expect(first, labels[index]).toMatch(/^Bring: /);
    expect(blocks.map(({ label }) => label)).toEqual(labels);
    // A workshop copied alone has the name of its page.
    expect(blocks.map(({ blueprintString: own }) => namesIn(own).labels[0])).toEqual(labels);
  });

  it('of equal factories and equal workshops: numbered in their book', async () => {
    const one = await build(request([['iron-gear-wheel', 1]], 'compact-factory'));
    const [{ spatial, blueprintString }] = one.blocks as [ExportArtifact['blocks'][number]];
    const copy = (index: number) => ({ blockId: `factory-${index}`, label: '', spatial: { ...spatial, id: `factory-${index}` }, blueprintString });
    const split = namedArtifact({ mode: 'blueprint-book', blueprintString: '', blocks: [1, 2, 3, 4].map(copy) }, request([['iron-gear-wheel', 4]], 'compact-factory'));
    expect(namesIn(split.blueprintString)).toMatchObject({
      book: 'Iron gear wheel 4/s in 4 factories', labels: ['Iron gear wheel 1/s (1 of 4)', 'Iron gear wheel 1/s (2 of 4)', 'Iron gear wheel 1/s (3 of 4)', 'Iron gear wheel 1/s (4 of 4)']
    });
    expect(split.blocks.map(({ blueprintString: own }) => namesIn(own).labels)).toEqual(Array.from({ length: 4 }, () => ['Iron gear wheel 1/s']));
    const twins = [1, 2].map((index) => ({ ...copy(index), spatial: { ...spatial, entities: [...spatial.entities] } }));
    expect(namesIn(namedArtifact({ mode: 'blueprint-book', blueprintString: '', blocks: twins }, request([['iron-gear-wheel', 2]])).blueprintString).labels)
      .toEqual(['Iron gear wheel 1/s (1 of 2)', 'Iron gear wheel 1/s (2 of 2)']);
  });

  it('name the surplus that has to be taken away, and keep the seed lines', { timeout: 120_000 }, async () => {
    const spaceAge = await loadSpaceAgeCatalog();
    const engine = { solver: new HighsProductionSolver({ selectLoadouts: true }) };
    const rails = await build(request([['rail', 1]], 'compact-factory', { gameVersion: 'space-age', surfaceId: 'vulcanus', beltTier: 'red', preferredMachines: ['foundry'] }), spaceAge, engine);
    const { labels, lines: [[, get]] } = namesIn(rails.blueprintString) as { labels: string[]; lines: [string[]] };
    expect(labels).toEqual(['Rail 1/s']);
    expect(get).toMatch(/^Get: rail 1\/s; also take away: [a-z ]+ [\d.]+\/s/);
    const bricks = await build(request([['concrete', 5], ['stone-brick', 2]], undefined, { gameVersion: 'space-age', surfaceId: 'vulcanus', beltTier: 'red', preferredMachines: ['foundry'] }), spaceAge, engine);
    const book = namesIn(bricks.blueprintString);
    // Molten iron that nobody needs is cast, so that the stone keeps coming.
    const caster = book.labels.findIndex((label) => label?.startsWith('Iron plate'));
    expect(book.lines[caster]!.slice(0, 2)).toEqual([expect.stringMatching(/^Bring: molten iron/), expect.stringMatching(/^Take away: iron plate/)]);
    const uranium = await build(request([['uranium-235', 0.02]]));
    const { lines } = namesIn(uranium.blueprintString);
    for (const [index, { spatial }] of uranium.blocks.entries()) expect(seedLines(lines[index]!.join('\n'))).toEqual(seedLines(spatial.description));
    expect(uranium.blocks.flatMap(({ spatial }) => seedLines(spatial.description)).length).toBeGreaterThan(0);
  });

  it('are the only thing that changes: the buildings do not depend on them', async () => {
    for (const layoutMode of ['compact-factory', 'main-bus', undefined] as const) {
      const artifact = await build(request([['automation-science-pack', 0.5]], layoutMode, { snapToGrid: layoutMode === 'main-bus' }));
      const other = namedArtifact(artifact, request([['stone', 7]], layoutMode));
      expect(other.blueprintString).not.toBe(artifact.blueprintString);
      expect(unnamed(other.blueprintString)).toEqual(unnamed(artifact.blueprintString));
      for (const block of artifact.blocks) {
        // The string that the records of the in-game stand know is the blueprint with the engine's own label.
        expect(engineString(block)).toBe(codec.encode(block.spatial, catalog));
        expect(unnamed(engineString(block))).toEqual(unnamed(block.blueprintString));
      }
      // The same names again, not twice.
      expect(namedArtifact(artifact, request([['automation-science-pack', 0.5]], layoutMode))).toEqual(artifact);
    }
  });
});
