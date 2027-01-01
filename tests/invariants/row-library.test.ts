import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import type { RowLibrary, WiredBlueprint } from '@fbs/engine';
import {
  BlueprintCodec, BlueprintValidationError, createRowFactoryStrategy, createStampValidation, EngineOrchestrator, engineString, floorTiles, LinearProductionSolver, renderGridToAscii
} from '@fbs/engine';
import { asCompactBlueprint, validationDomains } from '../../packages/engine/src/assemblers/compactBlueprint';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { stackedRowLibrary } from '../support/stackedRowLibrary';
import { graphKey } from '../../packages/engine/src/rows/rowLibrary';
import { buildRowLibrary, libraryFile, readLibrarySources, renderRowLibrary } from '../../tools/row-composer/src/library';
import { partitionOf, scenarioById } from '../../tools/row-composer/src/problem';

/**
 * Row factory library in the engine: the `rows` strategy reproduces the five recorded factories byte for byte with the
 * same strings that are pinned in `row-golden.test.ts` and measured by the stand; the blueprints pass the full check,
 * codec and determinism; any mismatch of a record is a miss, not an exception; without the strategy the engine is the
 * same.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();

/** Stacks and whole rows before dense factories; dense records are checked by `row-dense-candidates.test.ts`. References (`tests/invariants/row-golden.test.ts`): the same SHA-256, sizes and entities. */
const PINS: Readonly<Record<string, { width: number; height: number; entities: number; sha256: string; kind: 'whole' | 'stack' }>> = {
  'ac0.5-yellow-compact': { kind: 'whole', width: 16, height: 33, entities: 235, sha256: '0ef1e685066ecc1ee58efd45025bafbd54a15b55370075b3948747429167333b' },
  'automation-1.32-red-compact': { kind: 'whole', width: 9, height: 19, entities: 63, sha256: 'c9147f3c65a574e2e96e96e8f4adcd55128c2df3e0884a9d03ea6416050ba9dc' },
  'automation-pack-red-compact': { kind: 'whole', width: 9, height: 19, entities: 62, sha256: '5e66a0fcff3628533ab03f4b602e7b2399f2abab2660dc78e788125fbd8c8eca' },
  'automation-pack-yellow-compact': { kind: 'whole', width: 13, height: 24, entities: 132, sha256: '2a5441875dc8ecd17b67a235d61391bb172294eac8544274f1e2ac4d6dfd8169' },
  'chemical-pack-red-compact': { kind: 'whole', width: 29, height: 44, entities: 455, sha256: '55003edfe598da1c7261ba77a8f5010158166f52578772cf6c666f2af9e74253' },
  'chemical0.5-yellow-compact': { kind: 'stack', width: 29, height: 89, entities: 859, sha256: 'a65a8e603fc3cf064dcd79c3b376268c277426c42e02cc7a44546eb7ecd1c1c3' },
  'ec2.5-yellow-compact': { kind: 'whole', width: 21, height: 15, entities: 169, sha256: 'e29b4d1d510123985271a02d7559de665735492b6a4006493bac14e0ae122660' },
  'ec3-yellow-compact': { kind: 'whole', width: 27, height: 15, entities: 215, sha256: 'a7bad1708a34bc55d5cf27cc5d90432e63bfc964e135cf5e48cd558061db7ae8' },
  'ec3.75-yellow-compact': { kind: 'whole', width: 32, height: 14, entities: 238, sha256: '5b363d0bd49f30ce793c4ba2fdeae3f1c3f89e39d668c480bc22d471d3f4d0e3' },
  'ec4.3-red-compact': { kind: 'whole', width: 16, height: 14, entities: 76, sha256: '4bc6a1215e69c7e376506db3108772ee3466d5b0972cc4b261d6c1a02ea9cfc6' },
  'iron15-red-compact': { kind: 'whole', width: 24, height: 10, entities: 94, sha256: '2666b085e72d2ed001f770efdabb3da9ad66c971722beae5148d10deb1411bb7' },
  'iron15-yellow-compact': { kind: 'whole', width: 24, height: 13, entities: 225, sha256: 'a780e4264f1fa0c08ad108052e284b2dab4f082f04a299bfc165c80e15dda327' },
  'iron3.29-red-compact': { kind: 'whole', width: 9, height: 6, entities: 28, sha256: '1091e8adf6367ad9788b43dad85218728b4c8018d5f9bd5ed48d7ac510dedc31' },
  'lds-red-compact': { kind: 'whole', width: 36, height: 34, entities: 453, sha256: '33d08afe827ad05120398d8e9037c90e516935e93d18d064586e08b055b29afb' },
  'lds0.5-yellow-compact': { kind: 'stack', width: 22, height: 63, entities: 650, sha256: '1eec86b3529afaae46adfa5994ca735540f7ba2505159e585bf00b2ca3141745' },
  'logistic-1.06-red-compact': { kind: 'whole', width: 18, height: 21, entities: 159, sha256: '6d8ab931ba1df56e755fcac429f56ee87c5adc773fb72bc75b58672ceecfbe2b' },
  'logistic-pack-red-compact': { kind: 'whole', width: 18, height: 21, entities: 154, sha256: 'f984b6127dcd3b11a4a8a891eedb6900bbd93fe55b06871eb0ae9827a96e16ef' },
  'logistic-pack-yellow-compact': { kind: 'stack', width: 43, height: 29, entities: 382, sha256: '1d3d2a2bf0cac32b3e5917d1a09686815e5456720095e325474823406eb481c1' },
  'military-1.09-red-compact': { kind: 'whole', width: 34, height: 15, entities: 208, sha256: 'c249c8676cc05329a5bce8fe8be5b835432a9b330947de871e5b5cbb9cd71386' },
  'military-pack-red-compact': { kind: 'whole', width: 15, height: 31, entities: 167, sha256: 'dba922aea282bd72e82f5adf666171c6d044ec4a2456e82ff5f8f579e2b1c854' },
  'military-pack-yellow-compact': { kind: 'stack', width: 24, height: 50, entities: 542, sha256: 'b97c7acc7162d6101326c8257709519892df980c4cd052f1927fe00b9d22f683' },
  'plastic6-yellow-compact': { kind: 'whole', width: 25, height: 20, entities: 194, sha256: '23e3961b34d9603460909fea8974f2e45c1300653e3a00467b121a2a37560fbc' },
  'production-1.01-red-compact': { kind: 'stack', width: 46, height: 89, entities: 1172, sha256: '175686cfa224dbe1a97388899ee68f8bc1e9ab83528d7182c9d29078d5915503' },
  'production-pack-red-compact': { kind: 'stack', width: 46, height: 89, entities: 1172, sha256: '8f740e4e59411b5675b09c45fa43c48b7748f5111c77b5b49f6fc14321451337' },
  'production0.25-yellow-compact': { kind: 'stack', width: 35, height: 129, entities: 1235, sha256: '99b36cb5bc62fb3581aa0f8c3ca92a9b2fdd742824398495b3dc6097d04e9217' },
  'pu0.25-yellow-compact': { kind: 'stack', width: 35, height: 73, entities: 903, sha256: '10bc09563ead7b206c91e5afda8b7bb804ea34b97d2303bc1604b468486d184a' },
  'pu2-red-compact-d1': { kind: 'stack', width: 30, height: 117, entities: 1437, sha256: '0a3b4e8593993e1b67461deecce8451647f325bf6fa3fc8bcc30f06b1b8eb54f' },
  'pu2.06-red-compact-d1': { kind: 'stack', width: 30, height: 117, entities: 1437, sha256: '84a5175b1285bc541d85dea6fab681ce42b495fd04a9887f48321b19a2232a2f' },
  'research1-red-compact': { kind: 'stack', width: 68, height: 359, entities: 4768, sha256: '9f5955596eafabc17437698ca63b4e3f2f734d09ab4383dd4ceb1a3ff8618936' },
  'rocket-fuel-red-compact': { kind: 'whole', width: 28, height: 19, entities: 199, sha256: '0e00b3f98ae38cc3faf518260a841441920f3520cb53fc8028932dc577c6ad21' },
  'rocket-fuel0.5-yellow-compact': { kind: 'whole', width: 25, height: 28, entities: 267, sha256: '630980e5f0cb0a4847757cc089684230b39659d3f5060628c583bdfe9dc6e69c' },
  'rocket-part0.1-red-compact': { kind: 'stack', width: 33, height: 142, entities: 1277, sha256: '3ccc0b1d2125c3aa53c8d13e9048f61bf907f69a5d29db36cfb104dd5a0fe3a7' },
  'steel0.75-red-compact': { kind: 'whole', width: 24, height: 6, entities: 66, sha256: '6543c5caee64784f7bb4687204f03b394b67643fd71df6162013f2a19858951d' },
  'utility-pack-red-compact': { kind: 'stack', width: 41, height: 153, entities: 1725, sha256: 'b10237492f71821be34df14219fda4f84e282faf48c8b4716acc56cb08045711' }
};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const exclusive = (library?: RowLibrary) =>
  new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy({ library: library ?? stackedRowLibrary })], layoutStrategiesExclusive: true });
const errorsOf = (spatial: SpatialBlueprintIR) => createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error');
const isMachine = (prototypeId: string) => !!catalog.getEntity(prototypeId).craftingSpeed;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Row factory library', () => {
  it('the record key is the engine solver graph on the scenario request', async () => {
    for (const entry of stackedRowLibrary.entries) {
      const { intent } = scenarioById(entry.id);
      expect(entry.key, entry.id).toBe(graphKey(await new LinearProductionSolver().solve(intent, catalog), intent.options.beltTier, catalog.version));
    }
  });

  it('five records by id, keys differ, catalog and prototypes are from the engine catalog', () => {
    expect(stackedRowLibrary.entries.map(({ id }) => id)).toEqual(Object.keys(PINS));
    expect(new Set(stackedRowLibrary.entries.map(({ key }) => key)).size).toBe(stackedRowLibrary.entries.length);
    expect(stackedRowLibrary.catalogVersion).toBe(catalog.version);
    for (const id of Object.values(stackedRowLibrary.prototypes)) expect(() => catalog.getEntity(id), id).not.toThrow();
    for (const entry of stackedRowLibrary.entries) {
      const pin = PINS[entry.id]!;
      expect({ kind: entry.kind, label: entry.label, ...entry.expect }).toEqual({ kind: pin.kind, label: entry.id, width: pin.width, height: pin.height, entities: pin.entities, sha256: pin.sha256 });
    }
  });

  it('fresh: the generator gives the same file, and the SHA-256 pinned in library.json are the references', async () => {
    const built = await buildRowLibrary(catalog);
    expect(renderRowLibrary(built)).toBe(readFileSync(libraryFile, 'utf8').replace(/\r\n/g, '\n'));
    expect(Object.fromEntries(readLibrarySources().map(({ scenario, sha256: pin }) => [scenario, pin])))
      .toEqual(Object.fromEntries(Object.entries(PINS).map(([id, { sha256: pin }]) => [id, pin])));
  }, 60_000);

  it('the recorded stack split is the same as the tool\'s split search gives', async () => {
    for (const entry of stackedRowLibrary.entries.filter(({ kind }) => kind === 'stack')) {
      const partition = await partitionOf(scenarioById(entry.id), catalog);
      expect(entry.partition, entry.id).toEqual({
        workshops: partition!.workshops.map(({ id, copies, shares }) => ({ id, copies, shares })),
        links: partition!.links
      });
      expect(entry.workshops.map(({ id }) => id)).toEqual(partition!.workshops.map(({ id }) => id));
    }
  });

  for (const entry of stackedRowLibrary.entries) {
    const pin = PINS[entry.id]!;
    it(`${entry.id}: the engine reproduces the record — ${pin.width}×${pin.height}, ${pin.entities} entities, SHA-256 ${pin.sha256.slice(0, 8)}`, async () => {
      const random = vi.spyOn(Math, 'random');
      const now = vi.spyOn(Date, 'now');
      const intent = scenarioById(entry.id).intent;
      const first = await exclusive().run(intent, catalog);
      const second = await exclusive().run(intent, catalog);
      expect(random).not.toHaveBeenCalled();
      expect(now).not.toHaveBeenCalled();
      vi.restoreAllMocks();

      const { artifact, trace } = first;
      const spatial = artifact.blocks[0]!.spatial as WiredBlueprint;
      const ascii = renderGridToAscii(spatial, catalog);
      // Bytes: the reference, the library record and a repeated run.
      expect(sha256(engineString(artifact.blocks[0]!)), ascii).toBe(pin.sha256);
      expect(entry.expect.sha256).toBe(pin.sha256);
      expect(second.artifact.blueprintString).toBe(artifact.blueprintString);
      expect(artifact.mode).toBe('compact-factory');
      expect(spatial.label).toBe(entry.id);
      expect({ width: spatial.width, height: spatial.height, entities: spatial.entities.length })
        .toEqual({ width: pin.width, height: pin.height, entities: pin.entities });

      // Full engine check on the blueprint with furnace recipes and composition.
      expect(errorsOf(spatial), ascii).toEqual([]);
      const furnaces = spatial.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'furnace');
      const hasFurnaceInGraph = entry.workshops.some(({ graph }) => graph.nodes.some(({ machineId }) => catalog.getEntity(machineId).category === 'furnace'));
      if (hasFurnaceInGraph) expect(furnaces.length).toBeGreaterThan(0);
      expect(furnaces.every(({ recipeId }) => recipeId !== undefined)).toBe(true);

      // Codec: the string is the blueprint without furnace recipes; entities, coordinates, directions, undergrounds and wires are the same.
      const exported = exportable(spatial, catalog);
      expect(engineString(artifact.blocks[0]!)).toBe(codec.encode(exported, catalog));
      const decoded = codec.fromDto(codec.decode(artifact.blueprintString), catalog);
      const shape = (entities: WiredBlueprint['entities']) => entities
        .map(({ prototypeId, tx, ty, dir, undergroundType, recipeId }) => `${prototypeId} ${tx},${ty} ${dir} ${undergroundType ?? ''} ${recipeId ?? ''}`).sort();
      expect(shape(decoded.entities)).toEqual(shape(exported.entities));
      const at = (entities: WiredBlueprint['entities'], id: number) => {
        const entity = entities.find((candidate) => candidate.id === id)!;
        return `${entity.prototypeId}@${entity.tx},${entity.ty}`;
      };
      const pair = (a: string, b: string) => (a < b ? `${a}-${b}` : `${b}-${a}`);
      const expectedWires = [
        ...(spatial.powerConnections ?? []).map(([a, b]) => pair(at(spatial.entities, a), at(spatial.entities, b))),
        ...(spatial.wires ?? []).map(([a, , b]) => pair(at(spatial.entities, a), at(spatial.entities, b)))
      ].sort();
      const decodedWires = (decoded.wires ?? []).map(([a, , b]) => pair(at(decoded.entities, a), at(decoded.entities, b))).sort();
      expect(decodedWires).toEqual(expectedWires);
      expect(decodedWires.length).toBeGreaterThan(0);

      // Plan: row machines (one beacon or none), as many as there are machines in the blueprint; the area limit is at most the area.
      const nodes = trace.plan.blocks.flatMap((block) => block.nodes);
      const hasBeacon = (count: number | undefined) => (entry.options.modulePreset === 'none' ? !count : count === 1);
      expect(nodes.every(({ beaconCount }) => hasBeacon(beaconCount)), JSON.stringify(nodes.map(({ recipeId, beaconCount }) => [recipeId, beaconCount]))).toBe(true);
      const machines = spatial.entities.filter(({ prototypeId }) => isMachine(prototypeId)).length;
      expect(nodes.reduce((sum, { ceilMachineCount }) => sum + ceilMachineCount, 0)).toBe(machines);
      expect(floorTiles(trace.plan, catalog, catalog.getEntity(stackedRowLibrary.prototypes.beacon)).total).toBeLessThanOrEqual(spatial.width * spatial.height);
      expect(Object.values(trace.selectedStamps).map(({ stampId }) => stampId)).toEqual(trace.plan.blocks.map(() => 'layout:rows'));
      expect(trace.graph).toEqual(await new LinearProductionSolver().solve(intent, catalog));
      expect(first.factoryGraph.nodes.filter(({ kind }) => kind === 'block')).toHaveLength(trace.plan.blocks.length);

      if (entry.kind === 'stack') {
        // Stack: there is a composition, the validator takes the plan of each workshop copy separately.
        const copies = entry.partition!.workshops.reduce((sum, { copies: count }) => sum + count, 0);
        expect(trace.plan.blocks.map(({ id }) => id).sort()).toEqual([...entry.factory!.order].sort());
        expect('composition' in spatial).toBe(true);
        expect(validationDomains(spatial)).toHaveLength(copies);
        expect(trace.plan.links.some(({ fromBlockId, toBlockId }) => fromBlockId !== 'RAW_INPUT' && toBlockId !== 'FINAL_OUTPUT')).toBe(true);
      } else {
        expect(trace.plan.blocks.map(({ id }) => id)).toEqual([entry.id]);
      }
    }, 60_000);

    // Every record has a stand run (`rows:probe -- ingame`); a record without one is new bytes without proof.
    it(`${entry.id}: the stand is within tolerance exactly on these bytes`, () => {
      expect(entry.stand, entry.id).toBeDefined();
      const stand = entry.stand!;
      expect(stand.tolerance).toBeLessThanOrEqual(0.025);
      expect(stand.blueprintSha256).toBe(entry.expect.sha256);
      expect(stand.measured).toBeGreaterThanOrEqual(stand.planned * (1 - stand.tolerance));
    });
  }
});

describe('The rows strategy fails closed', () => {
  const pu2 = scenarioById('pu2-red-compact-d1').intent;
  const military = scenarioById('military-pack-red-compact').intent;
  const solver = new LinearProductionSolver();

  /** A direct strategy call: the result and how many times it solved. */
  async function compose(intent: ProductionIntent, library?: RowLibrary) {
    let solves = 0;
    const strategy = createRowFactoryStrategy({ library: library ?? stackedRowLibrary });
    const layout = await strategy.compose({ intent, catalog, solve: (request) => {
      solves++;
      return solver.solve(request, catalog);
    } });
    return { layout, solves };
  }

  const mutated = (change: (library: RowLibrary) => void): RowLibrary => {
    const copy = structuredClone(stackedRowLibrary);
    change(copy);
    return copy;
  };
  const entryOf = (library: RowLibrary, id: string) => library.entries.find((entry) => entry.id === id)!;

  it('hits a record with an unchanged library', async () => {
    const { layout, solves } = await compose(military);
    expect(solves).toBe(1);
    expect(layout?.spatial.entities).toHaveLength(167);
  });

  it('does not apply without solving: player limits, snapToGrid, book or bus mode', async () => {
    const cases: ProductionIntent[] = [
      { ...pu2, options: { ...pu2.options, constraints: { recipes: { disabled: ['kovarex-enrichment-process'] } } } },
      { ...pu2, options: { ...pu2.options, snapToGrid: true } },
      { ...pu2, layoutMode: undefined },
      { ...pu2, layoutMode: 'main-bus' }
    ];
    for (const intent of cases) expect(await compose(intent)).toEqual({ layout: undefined, solves: 0 });
  });

  it('an explicit player choice outside the graph: another beacon density or profile is a miss, although the graph matches the key (except ups d1)', async () => {
    // The `auto` graph matches the graph of explicit 8 beacons, the profile does not change the graph: the request parameters themselves are compared.
    const automation = scenarioById('automation-pack-red-compact').intent;
    const cases: Array<[string, ProductionIntent]> = [
      ['military-pack-red-compact', { ...military, options: { ...military.options, beaconDensity: 8 } }],
      ['automation-pack-red-compact', { ...automation, options: { ...automation.options, beaconDensity: 8 } }],
      ['automation-pack-red-compact', { ...automation, options: { ...automation.options, optimizationProfile: 'ups' } }],
      ['pu2-red-compact-d1', { ...pu2, options: { ...pu2.options, optimizationProfile: 'cheap' } }]
    ];
    for (const [id, intent] of cases) {
      const graph = await solver.solve(intent, catalog);
      expect(graphKey(graph, intent.options.beltTier, catalog.version), id).toBe(entryOf(stackedRowLibrary, id).key);
      expect(await compose(intent), id).toEqual({ layout: undefined, solves: 1 });
    }
    // `ups` with an explicit density of 1 takes the same record with the same bytes.
    // `ups` with `auto` (automation above) stays a miss. See `row-ups-admission.test.ts`.
    const ups = await compose({ ...pu2, options: { ...pu2.options, optimizationProfile: 'ups' } });
    expect(ups.layout?.spatial.label).toBe('pu2-red-compact-d1');
    expect(ups.layout?.spatial.entities).toHaveLength(1437);
    // Schema 2 reproduces the same record for an explicit density of 1 too.
    expect((await compose({ ...automation, options: { ...automation.options, beaconDensity: 1 } })).layout?.spatial.entities).toHaveLength(62);
    // The default density (no field) is 1: pu2-d1 without the explicit field hits the same record.
    const { beaconDensity: _density, ...rest } = pu2.options;
    expect((await compose({ ...pu2, options: rest })).layout?.spatial.entities).toHaveLength(1437);
  });

  it('does not apply without solving: another model, another catalog, an unknown prototype, another schema', async () => {
    const libraries = [
      mutated((library) => { library.modelVersion += 1; }),
      mutated((library) => { library.catalogVersion = `${library.catalogVersion}-other`; }),
      mutated((library) => { library.prototypes.pole = `${library.prototypes.pole}-missing`; }),
      mutated((library) => { (library as { schema: number }).schema = 1; })
    ];
    for (const library of libraries) expect(await compose(military, library)).toEqual({ layout: undefined, solves: 0 });
  });

  it('a miss without an exception: another graph, a changed problem fingerprint, entities, a placement out of bounds, copy order', async () => {
    const libraries: Array<[string, RowLibrary, ProductionIntent]> = [
      ['key', mutated((library) => { entryOf(library, 'military-pack-red-compact').key += ' '; }), military],
      ['node order', mutated((library) => { entryOf(library, 'military-pack-red-compact').workshops[0]!.graph.nodes.reverse(); }), military],
      ['port plan', mutated((library) => { entryOf(library, 'pu2-red-compact-d1').workshops[0]!.portPlan = { links: {} }; }), pu2],
      ['whole fingerprint', mutated((library) => { entryOf(library, 'military-pack-red-compact').workshops[0]!.problem.nets[0]![2] += 1; }), military],
      ['workshop fingerprint', mutated((library) => { entryOf(library, 'pu2-red-compact-d1').workshops[1]!.problem.machines[0]![3] += 1; }), pu2],
      ['entities', mutated((library) => { entryOf(library, 'military-pack-red-compact').expect.entities += 1; }), military],
      ['stack width', mutated((library) => { entryOf(library, 'pu2-red-compact-d1').expect.width -= 1; }), pu2],
      ['placement', mutated((library) => { entryOf(library, 'military-pack-red-compact').workshops[0]!.placement.placement.rows[0]![0] = 999; }), military],
      ['path choice', mutated((library) => { entryOf(library, 'military-pack-red-compact').workshops[0]!.placement.joint!.belts['0'] = [[99, 1, 0, 0]]; }), military],
      ['copy order', mutated((library) => { entryOf(library, 'pu2-red-compact-d1').factory!.order[0] = 'no-such-workshop#0'; }), pu2],
      ['trunk tracks', mutated((library) => { entryOf(library, 'pu2-red-compact-d1').factory!.tracks += 1; }), pu2],
      ['split without a workshop', mutated((library) => { entryOf(library, 'pu2-red-compact-d1').workshops.pop(); }), pu2]
    ];
    for (const [name, library, intent] of libraries) {
      const { layout, solves } = await compose(intent, library);
      expect(layout, name).toBeUndefined();
      expect(solves, name).toBe(1);
    }
  });

  it('in the improver (strategies only) a miss is LAYOUT_STRATEGY_MISS with the solver graph', async () => {
    // `pu2-yellow-compact-d1` composes the PU stack; the library has no labs of the yellow level.
    const yellow = scenarioById('research1-yellow-compact').intent;
    const error = await exclusive().run(yellow, catalog).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BlueprintValidationError);
    const { trace } = error as BlueprintValidationError;
    expect(trace.issues.map(({ code }) => code)).toEqual(['LAYOUT_STRATEGY_MISS']);
    expect(trace.graph).toEqual(await solver.solve(yellow, catalog));
    // A broken record in the improver is a miss too.
    const broken = mutated((library) => { entryOf(library, 'military-pack-red-compact').expect.entities += 1; });
    await expect(exclusive(broken).run(military, catalog)).rejects.toBeInstanceOf(BlueprintValidationError);
  });

  it('a strategy next to the ordinary path does not change the bytes of requests outside the library', async () => {
    const withRows = new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy({ library: stackedRowLibrary })] });
    // Yellow circuits slower than the smallest proven load (0.25/s).
    const slowEc: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId: 'electronic-circuit', ratePerSec: 0.1 }], options: { ...scenarioById('pu2-yellow-compact-d1').intent.options } };
    const slow = await withRows.run(slowEc, catalog);
    expect(slow.artifact.blueprintString).toBe((await new EngineOrchestrator().run(slowEc, catalog)).artifact.blueprintString);
    expect(Object.values(slow.trace.selectedStamps).some(({ stampId }) => stampId.startsWith('layout:'))).toBe(false);
    // Between a full chemical workshop (1/s) and the smallest proven load of two (1.001/s) there is no proof; the same gap of
    // PU (2/s) is closed by the capacity nominal `pu2.06`.
    const nearChemical: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId: 'chemical-science-pack', ratePerSec: 1.0005 }], options: scenarioById('chemical-pack-red-compact').intent.options };
    const plain = await new EngineOrchestrator().run(nearChemical, catalog);
    const mixed = await withRows.run(nearChemical, catalog);
    expect(mixed.artifact.blueprintString).toBe(plain.artifact.blueprintString);
    expect(Object.values(mixed.trace.selectedStamps).some(({ stampId }) => stampId.startsWith('layout:'))).toBe(false);
  }, 120_000);

  it('retainsProducts: exportable removes recipeId only for furnaces and final consumers, and the western research1 T-junction is valid in ASCII and the codec', async () => {
    for (const id of ['research1-red-compact', 'rocket-part0.1-red-compact'] as const) {
      const { artifact, trace } = await exclusive().run(scenarioById(id).intent, catalog);
      const spatial = artifact.blocks[0]!.spatial as WiredBlueprint;
      expect(spatial.outputs).toHaveLength(0);
      expect((spatial.production ?? []).flatMap((node) => node.outputs).length).toBeGreaterThan(0);
      expect(trace.plan.links.some((link) => link.fromBlockId !== 'RAW_INPUT' && link.toBlockId !== 'FINAL_OUTPUT')).toBe(true);
      const exported = exportable(spatial, catalog);
      const hasRecipe = exported.entities.filter((e) => e.recipeId !== undefined);
      expect(hasRecipe.every((e) => {
        const proto = catalog.getEntity(e.prototypeId);
        return proto.category !== 'furnace' && !proto.retainsProducts;
      })).toBe(true);
      const terminals = exported.entities.filter((e) => catalog.getEntity(e.prototypeId).retainsProducts);
      expect(terminals.length).toBeGreaterThan(0);
      expect(terminals.every((e) => e.recipeId === undefined)).toBe(true);
    }

    const research = await exclusive().run(scenarioById('research1-red-compact').intent, catalog);
    const sp = research.artifact.blocks[0]!.spatial as WiredBlueprint;
    const ascii = renderGridToAscii(sp, catalog);
    const researchBlock = asCompactBlueprint(sp)!.composition.blocks
      .find((block) => (block.production ?? []).some((node) => node.recipeId === 'research'))!;
    expect([researchBlock.width, researchBlock.height]).toEqual([59, 14]);
    const labRows = ascii
      .split('\n')
      .slice(researchBlock.ty, researchBlock.ty + researchBlock.height)
      .map((line) => line.slice(researchBlock.tx, researchBlock.tx + researchBlock.width));
    expect(labRows.join('').match(/X/g)).toHaveLength(23 * 9);
    // Checks the real 3-column western perpendicular T-junction in the lab block.
    expect(labRows.map((line) => line.slice(0, 3))).toEqual([
      '>v>', '.>^', '>^.', '>v.', '.>v', '>^v', '>v>',
      '.>>', '>^.', '...', '...', '...', '...', '...'
    ]);
    expect(errorsOf(sp)).toEqual([]);

    const rocket = await exclusive().run(scenarioById('rocket-part0.1-red-compact').intent, catalog);
    const siloSp = rocket.artifact.blocks[0]!.spatial as WiredBlueprint;
    const siloBlock = asCompactBlueprint(siloSp)!.composition.blocks
      .find((block) => (block.production ?? []).some((node) => node.recipeId === 'rocket-part'))!;
    const siloRows = renderGridToAscii(siloSp, catalog)
      .split('\n')
      .slice(siloBlock.ty, siloBlock.ty + siloBlock.height)
      .map((line) => line.slice(siloBlock.tx, siloBlock.tx + siloBlock.width));
    expect(siloRows.join('').match(/#/g)).toHaveLength(9 * 9);
    expect(errorsOf(siloSp)).toEqual([]);
  }, 60_000);
});
