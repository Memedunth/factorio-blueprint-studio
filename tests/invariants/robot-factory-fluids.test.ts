import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, buildRobotFactory, createRobotFactoryValidation, DagProductionSolver, renderGridToAscii } from '@fbs/engine';
import type { RobotFactory } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

/**
 * A robot factory with fluids: robots carry only items, so fluid reaches the machines by pipes from the blueprint edge.
 * The output in the game was measured by the stand.
 */
const catalog: IGameDataCatalog = new VanillaCatalog();
const codec = new BlueprintCodec();

class Given extends VanillaCatalog {
  constructor(private readonly given: ReadonlySet<string>) {
    super();
  }

  override getRecipesProducing(id: string) {
    return this.given.has(id) ? [] : super.getRecipesProducing(id);
  }
}

async function factory(itemId: string, ratePerSecond: number, given: readonly string[]): Promise<RobotFactory> {
  const intent: ProductionIntent = {
    targets: [{ itemId, ratePerSecond }], options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
  };
  return buildRobotFactory(await new DagProductionSolver().solve(intent, new Given(new Set(given))), {}, catalog);
}

const errors = ({ blueprint, intake, robotCount }: RobotFactory) => createRobotFactoryValidation({ intake, robotCount }).run(blueprint, catalog).filter(({ severity }) => severity === 'error');
const fluidInputs = ({ inputs }: SpatialBlueprintIR) => inputs.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId);

const CASES = [
  // One fluid, two fluids in one factory (acid and water), a fluid on the second step, and a rocket silo that keeps the product.
  { itemId: 'plastic-bar', rate: 2, given: ['petroleum-gas', 'coal'], fluids: ['petroleum-gas'] },
  { itemId: 'sulfur', rate: 2, given: ['petroleum-gas', 'water'], fluids: ['petroleum-gas', 'water'] },
  { itemId: 'battery', rate: 0.5, given: ['sulfuric-acid', 'iron-plate', 'copper-plate'], fluids: ['sulfuric-acid'] },
  { itemId: 'electric-engine-unit', rate: 0.5, given: ['lubricant', 'engine-unit', 'electronic-circuit'], fluids: ['lubricant'] }
] as const;

describe('robot factory with fluids', () => {
  it.each(CASES)('leads $fluids to the machines of $itemId', async ({ itemId, rate, given, fluids }) => {
    const result = await factory(itemId, rate, given);
    const { blueprint } = result;
    const ascii = renderGridToAscii(blueprint, catalog);
    expect(errors(result), ascii).toEqual([]);
    expect([...new Set(fluidInputs(blueprint))].sort(), ascii).toEqual([...fluids].sort());
    // Robots get no requests for fluids.
    const asked = blueprint.entities.flatMap(({ requestFilters }) => (requestFilters?.sections ?? []).flatMap(({ filters }) => (filters ?? []).map(({ name }) => name)));
    expect(asked.length).toBeGreaterThan(0);
    for (const fluid of fluids) expect(asked).not.toContain(fluid);
    const text = codec.encode(blueprint, catalog);
    expect(codec.encode({ ...codec.fromDto(codec.decode(text), catalog, blueprint.id), label: blueprint.label }, catalog)).toBe(text);
    expect(codec.encode((await factory(itemId, rate, given)).blueprint, catalog)).toBe(text);
  });

  it('feeds a silo that keeps its product', async () => {
    const result = await factory('rocket-part', 0.05, ['processing-unit', 'low-density-structure', 'rocket-fuel']);
    expect(errors(result)).toEqual([]);
    expect(result.blueprint.entities.filter(({ prototypeId }) => prototypeId === 'rocket-silo').length).toBeGreaterThan(0);
  });
});
