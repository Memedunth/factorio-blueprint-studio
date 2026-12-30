import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator, firstCopyCount, ReplicationSearch } from '@fbs/engine';
import type { CompactBlueprint, ModuleBuild, ModuleBuilds } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent, ValidationIssue } from '@fbs/ir';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * The `moduleBuilds` port of the replication rung: modules built somewhere else, in any order or not at all, give the
 * factory and the diagnostics of the rung that builds them itself.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const intent: ProductionIntent = {
  layoutMode: 'compact-factory', targets: [{ itemId: 'plastic-bar', ratePerSecond: 12 }],
  options: {
    gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
    modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 'auto'
  }
};
/** Stamp tiles that make the search start at four copies. */
const book = 30_000;

interface Rung {
  replicate(book: number, sorterRows: number, ctx: { intent: ProductionIntent; catalog: IGameDataCatalog }, share: undefined, modules: unknown):
    Promise<{ spatial: CompactBlueprint; issues: ValidationIssue[] } | undefined>;
  moduleBuilds(ctx: { intent: ProductionIntent }): { expect(search: ReplicationSearch): void; release(): void } | undefined;
}

/**
 * The rung alone: a plan small enough for a test never leaves the flat composer. `ahead` — the port is asked before the
 * rung, as the ladder does for a book above the limit.
 */
async function rung(moduleBuilds?: ModuleBuilds, ahead = true) {
  const engine = new EngineOrchestrator({ ...(moduleBuilds && { moduleBuilds }) });
  const internals = engine as unknown as Rung;
  const modules = internals.moduleBuilds({ intent });
  if (ahead) modules?.expect(new ReplicationSearch(firstCopyCount(book)));
  const factory = (await internals.replicate(book, 0, { intent, catalog }, undefined, modules))!;
  modules?.release();
  return { bytes: codec.encode(factory.spatial, catalog), spatial: factory.spatial, issues: factory.issues, search: engine.lastReplication };
}

const permutations = (list: readonly number[]): number[][] => list.length < 2 ? [[...list]]
  : list.flatMap((head, index) => permutations(list.filter((_, at) => at !== index)).map((tail) => [head, ...tail]));

describe('modules of the replication rung built elsewhere', () => {
  let alone: Awaited<ReturnType<typeof rung>>;
  let counts: number[];
  const builds = new Map<number, ModuleBuild>();

  beforeAll(async () => {
    alone = await rung();
    counts = alone.search!.attempts.map(({ n }) => n);
    const builder = new EngineOrchestrator();
    // A module comes back as a structured clone, as a Worker sends it.
    for (const n of counts) builds.set(n, structuredClone(await builder.buildReplicationModule(intent, n, catalog)));
  });

  it('gives the same factory and diagnostics whatever the order of the results', async () => {
    expect(counts.length).toBeGreaterThanOrEqual(3);
    for (const order of permutations(counts)) {
      const arrived = new Map(counts.map((n) => {
        let settle!: () => void;
        const promise = new Promise<ModuleBuild>((resolve) => { settle = () => resolve(builds.get(n)!); });
        return [n, { promise, settle }];
      }));
      const taken: number[] = [];
      let released = 0;
      const running = rung({
        expect: () => undefined,
        take: (_, n) => {
          taken.push(n);
          return arrived.get(n)!.promise;
        },
        release: () => { released += 1; }
      });
      for (const n of order) {
        await new Promise((resolve) => setTimeout(resolve));
        arrived.get(n)!.settle();
      }
      expect(await running).toEqual(alone);
      expect(taken).toEqual(counts);
      expect(released).toBe(1);
    }
  });

  it('asks ahead for every count it takes, the taken one first', async () => {
    const wishes: number[][] = [];
    const taken: number[] = [];
    await rung({
      expect: (whole, copies) => {
        expect(whole).toBe(intent);
        wishes.push([...copies]);
      },
      take: async (_, n) => {
        taken.push(n);
        return builds.get(n);
      },
      release: () => undefined
    });
    expect(taken).toEqual(counts);
    // The first wish comes before the rung.
    expect(wishes[0]).toEqual(wishes[1]);
    expect(wishes.slice(1).map(([first]) => first)).toEqual(taken);
    taken.slice(1).forEach((n, index) => expect(wishes[index + 1]).toContain(n));
  });

  it('builds the first module itself when nobody was asked before the rung, and takes the others', async () => {
    const taken: number[] = [];
    const wishes: number[][] = [];
    expect(await rung({
      expect: (_, copies) => { wishes.push([...copies]); },
      take: async (_, n) => {
        taken.push(n);
        return builds.get(n);
      },
      release: () => undefined
    }, false)).toEqual(alone);
    expect(taken).toEqual(counts.slice(1));
    expect(wishes[0]).not.toContain(counts[0]);
  });

  it.each<[string, Partial<ModuleBuilds>]>([
    ['throws when asked', { expect: () => { throw new Error('no workers'); } }],
    ['rejects', { take: () => Promise.reject(new Error('crash')) }],
    ['throws when read', { take: () => { throw new Error('crash'); } }],
    ['has no module', { take: () => Promise.resolve(undefined) }],
    ['loses every module but the first', { take: (_, n) => n === counts[0] ? Promise.resolve(builds.get(n)) : Promise.reject(new Error('crash')) }],
    ['throws when released', { release: () => { throw new Error('gone'); } }]
  ])('builds the modules itself when the port %s', async (_, broken) => {
    expect(await rung({ expect: () => undefined, take: async () => undefined, release: () => undefined, ...broken })).toEqual(alone);
  });

  it('predicts the next counts of the search for every outcome', () => {
    expect(new ReplicationSearch(3).ahead()).toEqual([3, 2, 4]);
    expect(new ReplicationSearch(2).ahead()).toEqual([2, 3, 4]);
    expect(new ReplicationSearch(9).ahead(1)).toEqual([9]);
    /** Walks every sequence of outcomes: a failure, a larger factory, a smaller one. */
    const walk = (first: number, outcomes: readonly number[]) => {
      const search = new ReplicationSearch(first);
      let best = 1_000;
      let ahead = search.ahead();
      for (const outcome of outcomes) {
        const n = search.next();
        expect(search.ahead(1)).toEqual(n === undefined ? [] : [n]);
        if (n === undefined) return;
        expect(ahead).toContain(n);
        ahead = search.ahead();
        search.report(n, outcome === 0 ? undefined : { area: outcome === 1 ? best + 1 : --best, entities: 1 });
      }
    };
    for (const first of [2, 3, 5]) for (let code = 0; code < 3 ** 6; code++) {
      walk(first, Array.from({ length: 6 }, (_, digit) => Math.floor(code / 3 ** digit) % 3));
    }
    const none = new ReplicationSearch(2, 6, () => false, 6);
    expect(none.ahead()).toEqual([]);
  });
});
