import { describe, expect, it } from 'vitest';
import { DatasetCatalog, loadSpaceAgeCatalog, spaceAgePreferredMachines, vanillaDataset, vanillaProfile } from '@fbs/data';
import {
  BlueprintCodec, buildBlockSpec, burnerFuel, createDefaultStampRegistry, createStampValidation, EngineOrchestrator, LaneFlowValidationRule,
  plannedMachineEffects, productiveAmount, recipeProductivity, renderGridToAscii
} from '@fbs/engine';
import type { ValidatorKernelFactory } from '@fbs/engine';
import type { BuildContext, IGameDataCatalog, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { sharedSolidItems, withoutClosedLoopLinks } from '../../packages/engine/src/stamps/catalystLoop.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

/**
 * Catalyst loops closed inside the block (`closeCatalystLoops`). One case per kind of loop, on the committed data sets
 * only (vanilla and `packages/data/src/generated/space-age.json`):
 * - a recipe that returns its own catalyst: Kovarex (U-235 gains, U-238 is short) and `pentapod-egg` (gain);
 * - a burner machine that makes its own fuel: `nutrients-from-bioflux` in a biochamber (gain);
 * - a crusher that returns part of its input: `metallic-asteroid-crushing` (loss: the input brings the rest);
 * - a spoilable catalyst on a short clock: `iron-bacteria-cultivation` (60 s).
 * For each, at 0.01, 1.01, 3.17/s and the largest rate one machine row carries: the loop is closed (no item on both
 * sides of the block), 0 errors of `ValidationPipeline`, the ports carry the net rates of the plan by lane flow, the
 * returned item reaches the machines' input belt at the planned gross rate (lane flow), codec round-trip, the same
 * bytes twice, and an ASCII snapshot (reviewed by hand).
 */
const vanilla = new DatasetCatalog(vanillaDataset, vanillaProfile);
const spaceAge = await loadSpaceAgeCatalog();
const registry = createDefaultStampRegistry();
const validation = createStampValidation();
const codec = new BlueprintCodec();

interface LoopCase {
  label: string;
  catalog: IGameDataCatalog;
  recipeId: string;
  machineId: string;
  /** The item whose rate the request names: the loop's own item, or the crusher's ore. */
  product: string;
  surfaceId?: string;
}

const cases: LoopCase[] = [
  { label: 'Kovarex (gain and loss)', catalog: vanilla, recipeId: 'kovarex-enrichment-process', machineId: 'centrifuge', product: 'uranium-235' },
  { label: 'pentapod-egg (gain)', catalog: spaceAge, recipeId: 'pentapod-egg', machineId: 'biochamber', product: 'pentapod-egg', surfaceId: 'gleba' },
  { label: 'own fuel (gain)', catalog: spaceAge, recipeId: 'nutrients-from-bioflux', machineId: 'biochamber', product: 'nutrients', surfaceId: 'gleba' },
  { label: 'crushing (loss)', catalog: spaceAge, recipeId: 'metallic-asteroid-crushing', machineId: 'crusher', product: 'iron-ore', surfaceId: 'space-platform' },
  { label: 'bacteria (gain, spoils in 60 s)', catalog: spaceAge, recipeId: 'iron-bacteria-cultivation', machineId: 'biochamber', product: 'iron-bacteria', surfaceId: 'gleba' }
];

function contextOf({ catalog, surfaceId }: LoopCase): BuildContext {
  const intent: ProductionIntent = {
    targets: [],
    options: catalog === vanilla
      ? { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book' }
      : { gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', ...(surfaceId && { surfaceId }) }
  };
  return { catalog, intent };
}

/**
 * The plan of one recipe at `rate` net of `product`, as the solver plans it: gross ingredients and products per craft
 * (productivity of the machine included), and a burner's fuel as one more input (`fuelDemand`).
 */
function nodeOf({ catalog, recipeId, machineId, product }: LoopCase, rate: number): ProductionNode {
  const recipe = catalog.getRecipe(recipeId);
  const machine = catalog.getEntity(machineId);
  const effects = plannedMachineEffects(catalog, machine, undefined, 0);
  const productivity = recipeProductivity(recipe, effects);
  const made = (itemId: string) => recipe.results.filter((result) => result.itemId === itemId)
    .reduce((sum, result) => sum + productiveAmount(result, productivity), 0);
  const used = (itemId: string) => recipe.ingredients.filter((ingredient) => ingredient.itemId === itemId).reduce((sum, { amount }) => sum + amount, 0);
  const fuel = burnerFuel(machine, catalog);
  const craftSec = recipe.craftTimeSec / effects.craftingSpeed;
  const burned = fuel?.itemId === product ? fuel.perSecond * craftSec : 0;
  const crafts = rate / (made(product) - used(product) - burned);
  const exact = crafts * craftSec;
  return {
    id: recipeId, recipeId, machineId, exactMachineCount: exact, ceilMachineCount: Math.max(1, Math.ceil(exact - 1e-9)),
    inputs: [
      ...recipe.ingredients.map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSec: amount * crafts })),
      ...(fuel ? [{ itemId: fuel.itemId, isFluid: false, ratePerSec: fuel.perSecond * exact }] : [])
    ],
    outputs: recipe.results.map((result) => ({ itemId: result.itemId, isFluid: result.isFluid, ratePerSec: productiveAmount(result, productivity) * crafts }))
  };
}

function build(loopCase: LoopCase, rate: number) {
  const ctx = contextOf(loopCase);
  const node = nodeOf(loopCase, rate);
  const block = buildBlockSpec(node, undefined, ctx.intent, ctx.catalog);
  const candidate = registry.select(block, ctx, validation);
  return { ctx, node, block, candidate, gross: { ...candidate.strategy.build(block, ctx), production: block.nodes } as SpatialBlueprintIR };
}

const machineRows = (spatial: SpatialBlueprintIR, machineId: string) =>
  new Set(spatial.entities.filter(({ prototypeId }) => prototypeId === machineId).map(({ ty }) => ty)).size;

function largestOneRowRate(loopCase: LoopCase): number {
  const oneRow = (rate: number) => {
    try {
      const { candidate } = build(loopCase, rate);
      return !!candidate.catalystLoop?.closed && machineRows(candidate.spatial, loopCase.machineId) === 1;
    } catch {
      return false;
    }
  };
  let low = 0.01;
  let high = 0.02;
  while (oneRow(high) && high < 1e4) [low, high] = [high, high * 2];
  while (high / low > 1.01) {
    const middle = Math.sqrt(low * high);
    if (oneRow(middle)) low = middle;
    else high = middle;
  }
  return Math.floor(low * 100) / 100;
}

const shape = ({ entities }: SpatialBlueprintIR) => entities.map(({ prototypeId, tx, ty, dir, undergroundType, splitterOutputPriority, splitterFilterItemId }) =>
  [prototypeId, tx, ty, dir, undergroundType ?? null, splitterOutputPriority ?? null, splitterFilterItemId ?? null]);

describe.each(cases)('catalyst loop: $label', (loopCase) => {
  const largest = largestOneRowRate(loopCase);

  it('one machine row carries a closed loop up to the largest rate', () => {
    expect(largest).toBeGreaterThan(0.01);
    const { candidate } = build(loopCase, largest);
    expect(candidate.catalystLoop?.closed).toBe(true);
    expect(machineRows(candidate.spatial, loopCase.machineId)).toBe(1);
  });

  it.each([0.01, 1.01, 3.17, 'largest'] as const)('%s/s: closed, valid, net ports, loop at the gross rate, codec, same bytes', { timeout: 120_000 }, (which) => {
    const rate = which === 'largest' ? largest : which;
    const { ctx, node, candidate, gross } = build(loopCase, rate);
    const { catalog } = ctx;
    const spatial = candidate.spatial;
    expect(candidate.catalystLoop).toMatchObject({ closed: true });
    expect(sharedSolidItems(spatial)).toEqual([]);
    expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);

    // Net ports of the plan: each returned item crosses the block boundary at its net rate only, and lane flow
    // delivers every output port at its rate.
    const returned = sharedSolidItems(gross);
    expect(returned.length).toBeGreaterThan(0);
    const planned = (flows: ProductionNode['inputs'], itemId: string) =>
      flows.filter((flow) => flow.itemId === itemId && !flow.isFluid).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    const portRate = (ports: SpatialBlueprintIR['inputs'], itemId: string) =>
      ports.filter((port) => port.itemId === itemId && !port.isFluid).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    for (const itemId of returned) {
      const net = planned(node.outputs, itemId) - planned(node.inputs, itemId);
      expect(portRate(spatial.outputs, itemId) - portRate(spatial.inputs, itemId)).toBeCloseTo(net, 9);
      expect(net > 0 ? portRate(spatial.inputs, itemId) : portRate(spatial.outputs, itemId)).toBe(0);
    }
    const laneFlow = new LaneFlowValidationRule();
    const lanes = laneFlow.portLanes(spatial, catalog);
    for (const port of spatial.outputs.filter(({ isFluid }) => !isFluid)) {
      expect(lanes(port.id)[0] + lanes(port.id)[1]).toBeCloseTo(port.ratePerSec, 8);
    }

    // The returned item reaches the machines' input belt (the block's old input port) at the plan's gross demand,
    // plus the surplus of a gain loop that passes the machines on its way out; a loop whose machines need back more
    // than half of what they make (`holdShare`, Kovarex) keeps a stock instead and lets only the overflow leave before
    // the machines. No machine starves (0 errors above).
    expect(laneFlow.validate(spatial, catalog)).toEqual([]);
    const anchor = gross.entities.find(({ prototypeId }) => prototypeId === loopCase.machineId)!;
    const moved = spatial.entities.find(({ id }) => id === anchor.id)!;
    const [dx, dy] = [moved.tx - anchor.tx, moved.ty - anchor.ty];
    for (const itemId of returned) {
      const net = planned(node.outputs, itemId) - planned(node.inputs, itemId);
      const passing = planned(node.inputs, itemId) <= 0.5 * planned(node.outputs, itemId) ? Math.max(0, net) : 0;
      for (const port of gross.inputs.filter((p) => p.itemId === itemId && !p.isFluid)) {
        const share = port.ratePerSec / portRate(gross.inputs, itemId);
        const flow = LaneFlowValidationRule.flowAt(spatial, dx, port.offsetTile! + dy, itemId)!;
        // `used`: what the machines and the surplus port draw there; a hold loop offers more, which backs up.
        expect(flow.used).toBeCloseTo(port.ratePerSec + share * passing, 8);
        expect(flow.arrived).toBeGreaterThanOrEqual(flow.used - 1e-9);
      }
    }

    const decoded = codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog);
    expect(shape(decoded)).toEqual(shape(spatial));
    expect(codec.encode(build(loopCase, rate).candidate.spatial, catalog)).toBe(codec.encode(spatial, catalog));
    expect(renderGridToAscii(spatial, catalog)).toMatchSnapshot();
    expect(spatial.description).toMatch(/^Catalyst loop \(/);
  });
});

it('returns short-lived catalysts within each row and reserves 600 seconds of overflow', { timeout: 120_000 }, () => {
  const bacteria = cases.find(({ recipeId }) => recipeId === 'iron-bacteria-cultivation')!;
  const { candidate } = build(bacteria, 197);
  expect(candidate.catalystLoop?.closed).toBe(true);
  const { spatial } = candidate;
  expect(spatial.outputs.length).toBeGreaterThan(12);
  expect(validation.run(spatial, spaceAge).filter(({ severity }) => severity === 'error')).toEqual([]);
  const rows = renderGridToAscii(spatial, spaceAge).split('\n');
  expect(rows.filter((row) => row.includes('<<<'))).toHaveLength(spatial.outputs.length);
  for (const port of spatial.outputs) {
    const y = port.offsetTile!;
    const fork = spatial.entities.find((e) => e.ty === y && e.splitterOutputPriority === 'left');
    expect(fork).toBeDefined();
    const slots = spatial.entities.filter((e) => e.ty === y + 3)
      .reduce((sum, e) => sum + (spaceAge.getEntity(e.prototypeId).container?.inventorySize ?? 0), 0);
    expect(slots * spaceAge.getStackSize('iron-ore')!).toBeGreaterThanOrEqual(port.ratePerSec * 600);
  }
  expect(shape(codec.fromDto(codec.decode(codec.encode(spatial, spaceAge)), spaceAge))).toEqual(shape(spatial));
});

// The site validates on the Rust kernel (`webKernels.ts`): it must close the same loops (`npm run validators:wasm`).
const wasm = loadValidatorsModule();

describe.each(cases)('catalyst loop on the Rust validators: $label', (loopCase) => {
  it.skipIf(!wasm).each([0.01, 1.01, 3.17])('%s/s: the same closed loop, issues and bytes as on TypeScript', { timeout: 120_000 }, (rate) => {
    const ctx = contextOf(loopCase);
    const block = buildBlockSpec(nodeOf(loopCase, rate), undefined, ctx.intent, ctx.catalog);
    const expected = registry.select(block, ctx, validation);
    const actual = registry.select(block, ctx, createStampValidation(createWasmValidatorKernel(wasm!)));
    expect(actual.catalystLoop).toEqual(expected.catalystLoop);
    expect(actual.catalystLoop?.closed).toBe(true);
    expect(JSON.stringify(actual.issues)).toBe(JSON.stringify(expected.issues));
    expect(codec.encode(actual.spatial, ctx.catalog)).toBe(codec.encode(expected.spatial, ctx.catalog));
  });
});

/**
 * The single-blueprint layouts (`compact-factory`, `main-bus`) take the block with its loop closed, and the plan's
 * links of the looped item are re-paired to the net ports (`withoutClosedLoopLinks`). One request per kind of loop whose
 * plan holds the looped recipe (Gleba and the egg block take their nutrients or bioflux as supplied items, so the plan
 * is the loop's block alone, as in `tests/invariants/catalyst-loops.test.ts` above). Each builds with 0 errors, without
 * `CATALYST_GROSS_PORTS`, codec round-trip, an ASCII snapshot (reviewed by hand) and, with the Rust validators built
 * (`npm run validators:wasm`), the same issues and bytes on them.
 */
interface FactoryLoopCase {
  label: string;
  recipeId: string;
  itemId: string;
  surfaceId?: string;
  supplied?: string[];
  /** Rates of the request (default 0.1 and 1/s). */
  rates?: readonly [number, number];
}

const factoryCases: FactoryLoopCase[] = [
  // Kovarex at 1 U-235/s needs about 80 centrifuges: the compact composer and the bus give up on it with or without the
  // loop (`COMPACT_ROUTING_BUDGET`, `COMPACT_ROUTING_UNREACHABLE`), so its rates are smaller.
  { label: 'Kovarex (hold and loss)', recipeId: 'kovarex-enrichment-process', itemId: 'uranium-235', rates: [0.05, 0.1] },
  { label: 'pentapod-egg (gain)', recipeId: 'pentapod-egg', itemId: 'pentapod-egg', surfaceId: 'gleba', supplied: ['nutrients'] },
  { label: 'own fuel (gain)', recipeId: 'nutrients-from-bioflux', itemId: 'nutrients', surfaceId: 'gleba', supplied: ['bioflux'] },
  { label: 'bacteria (gain, spoils in 60 s)', recipeId: 'iron-bacteria-cultivation', itemId: 'iron-bacteria', surfaceId: 'gleba', supplied: ['bioflux'],
    // Below about 0.33/s the plan makes bacteria from jelly: a loop that crafts rarer than every 15 s dies in the game.
    rates: [0.5, 1] },
  { label: 'crushing (loss)', recipeId: 'metallic-asteroid-crushing', itemId: 'iron-ore', surfaceId: 'space-platform' }
];

function factoryIntent({ itemId, surfaceId, supplied }: FactoryLoopCase, layoutMode: 'compact-factory' | 'main-bus', rate: number): ProductionIntent {
  const options: ProductionIntent['options'] = surfaceId
    ? {
      gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId,
      preferredMachines: [...(spaceAgePreferredMachines as Readonly<Record<string, readonly string[]>>)[surfaceId]!],
      ...(supplied && { suppliedItems: supplied.map((id) => ({ itemId: id })) })
    }
    : { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book' };
  return { layoutMode, targets: [{ itemId, ratePerSecond: rate }], options };
}

const orchestratorFor = (loopCase: FactoryLoopCase, validatorKernel?: ValidatorKernelFactory) => new EngineOrchestrator({
  ...(loopCase.surfaceId && { solver: new HighsProductionSolver({ selectLoadouts: true }) }),
  ...(validatorKernel && { validatorKernel })
});

describe.each(factoryCases)('catalyst loop in a single-blueprint factory: $label', (loopCase) => {
  const catalog = loopCase.surfaceId ? spaceAge : vanilla;
  const [low, high] = loopCase.rates ?? [0.1, 1];
  it.each([['compact-factory', low], ['compact-factory', high], ['main-bus', low], ['main-bus', high]] as const)(
    '%s %s/s: loop closed, 0 errors, no gross ports, codec, ASCII', { timeout: 240_000 }, async (layoutMode, rate) => {
      const { trace, artifact } = await orchestratorFor(loopCase).run(factoryIntent(loopCase, layoutMode, rate), catalog);
      expect(trace.plan.blocks.some(({ nodes }) => nodes.some(({ recipeId }) => recipeId === loopCase.recipeId))).toBe(true);
      expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(trace.issues.filter(({ code }) => code === 'CATALYST_GROSS_PORTS')).toEqual([]);
      expect(artifact.blocks).toHaveLength(1);
      const spatial = artifact.blocks[0]!.spatial;
      expect(spatial.entities.some(({ recipeId }) => recipeId === loopCase.recipeId)).toBe(true);
      expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      const decoded = codec.fromDto(codec.decode(artifact.blueprintString), catalog);
      expect(shape(decoded)).toEqual(shape(spatial));
      expect(renderGridToAscii(spatial, catalog)).toMatchSnapshot();
    });

  it.skipIf(!wasm).each([['compact-factory', low], ['main-bus', high]] as const)(
    '%s %s/s: the same issues and bytes on the Rust validators', { timeout: 240_000 }, async (layoutMode, rate) => {
      const intent = factoryIntent(loopCase, layoutMode, rate);
      const expected = await orchestratorFor(loopCase).run(intent, catalog);
      const actual = await orchestratorFor(loopCase, createWasmValidatorKernel(wasm!)).run(intent, catalog);
      expect(actual.trace.issues.filter(({ code }) => code === 'CATALYST_GROSS_PORTS')).toEqual([]);
      expect(JSON.stringify(actual.trace.issues)).toBe(JSON.stringify(expected.trace.issues));
      expect(actual.artifact.blueprintString).toBe(expected.artifact.blueprintString);
    });
});

describe('the plan of a factory with a closed loop', () => {
  const link = (fromBlockId: string, toBlockId: string, itemId: string, ratePerSec: number) =>
    ({ fromBlockId, toBlockId, itemId, isFluid: false, ratePerSec, laneCount: 1 });
  const port = (id: string, itemId: string, ratePerSec: number, side: 'left' | 'right') => ({ id, itemId, isFluid: false, ratePerSec, laneCount: 1, side });
  const plan = (links: ReturnType<typeof link>[]) => ({ blocks: [], links });

  it('re-pairs the looped item through the net port and keeps a block with gross ports as it is', () => {
    // A loss loop (crusher) that sent its returned chunk to another crusher: that crusher now takes it from the source.
    const crusher = { spec: { id: 'a' }, spatial: { inputs: [port('in', 'chunk', 0.8, 'left')], outputs: [port('out', 'ore', 10, 'right')] } };
    const loss = plan([link('RAW_INPUT', 'a', 'chunk', 1), link('a', 'a', 'chunk', 0.15), link('a', 'b', 'chunk', 0.05), link('a', 'c', 'ore', 10)]);
    expect(withoutClosedLoopLinks(loss, [crusher]).links).toEqual([
      link('RAW_INPUT', 'a', 'chunk', 0.95), link('a', 'c', 'ore', 10), link('RAW_INPUT', 'b', 'chunk', 0.05)
    ].map((expected) => expect.objectContaining({ ...expected, ratePerSec: expect.closeTo(expected.ratePerSec, 12) })));
    // A gain loop: the feedback link goes, the net output stays.
    const egg = { spec: { id: 'e' }, spatial: { inputs: [port('n', 'nutrients', 1, 'left')], outputs: [port('out', 'egg', 0.6, 'right')] } };
    const gain = plan([link('e', 'e', 'egg', 0.4), link('e', 'FINAL_OUTPUT', 'egg', 0.6), link('RAW_INPUT', 'e', 'nutrients', 1)]);
    expect(withoutClosedLoopLinks(gain, [egg]).links).toEqual([link('e', 'FINAL_OUTPUT', 'egg', 0.6), link('RAW_INPUT', 'e', 'nutrients', 1)]);
    // Gross ports (no frame): the plan is the same object.
    const open = { spec: { id: 'e' }, spatial: { inputs: [port('in', 'egg', 0.4, 'left')], outputs: [port('out', 'egg', 1, 'right')] } };
    expect(withoutClosedLoopLinks(gain, [open])).toBe(gain);
  });
});
