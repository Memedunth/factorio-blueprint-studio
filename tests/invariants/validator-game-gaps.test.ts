import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BeltRoutingRule, createStampValidation, FluidRoutingRule, LinearProductionSolver, renderGridToAscii, rowLibrary } from '@fbs/engine';
import type { CardinalDir, PlacedEntity, PortSpec, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { getActiveFluidPorts } from '../../packages/engine/src/grid/fluidGeometry';
import { createRowSearchStrategy } from '../../packages/engine/src/rows/rowSearchStrategy';
import { FactorySearch } from '../../packages/engine/src/rows/search/factorySearch';
import { jointSearcher } from '../../packages/engine/src/rows/search/searcher';
import { starvedFluids } from '../../packages/engine/src/rows/search/starvedFluids';
import { FluidBalanceRule } from '../../packages/engine/src/validators/fluidBalanceRule';

/**
 * Defects with which dense blueprints passed validation with 0 errors yet gave 40–56 % of plan in the game: opposing
 * tunnels in one row, a port belt facing the player, cracking without a condition next to lubricant, and a fluid port
 * with doubled rate.
 */
const catalog = new VanillaCatalog();
const port = (id: string, itemId: string, ratePerSec: number, side: PortSpec['side'], offsetTile: number, isFluid = false): PortSpec =>
  ({ id, itemId, isFluid, ratePerSec, laneCount: 1, side, offsetTile });
const blueprint = (width: number, height: number, entities: Array<Omit<PlacedEntity, 'id'>>, rest: Partial<SpatialBlueprintIR> = {}): SpatialBlueprintIR => ({
  id: 'gap', label: 'gap', width, height, inputs: [], outputs: [], ...rest, entities: entities.map((entity, index) => ({ id: index + 1, ...entity }))
});

describe('Tunnel mouths connect as in the game', () => {
  /**
   * Every row was played in 2.1.28 (`underground_belt_neighbour`, `get_fluid_box_pipe_connections`), in both build
   * orders. `>` and `)` are an input and an output facing east, `<` and `(` facing west, `^` is an input facing north;
   * the second line says whether each mouth reaches its other end.
   */
  const mouths: Record<string, [CardinalDir, 'input' | 'output']> = {
    '>': ['E', 'input'], ')': ['E', 'output'], '<': ['W', 'input'], '(': ['W', 'output'], '^': ['N', 'input']
  };
  it.each([
    ['>..)', '++'], ['><.)', '---'], ['>.<)', '---'], ['>(.)', '---'], ['>(<)', '-++-'], ['(><)', '----'], ['>>))', '-++-'],
    ['>^.)', '+-+'], ['>.<', '--'], ['(.)', '--'], ['>)(<', '++++'], [')..)>.)', '--++'], ['>..).)', '++-'], ['>.>.)', '-++'], ['>....)', '++'], ['>.....)', '--']
  ])('belts %s', (row, joined) => {
    const entities = [...row].flatMap((mark, tx) => {
      const mouth = mouths[mark];
      return mouth ? [{ prototypeId: 'underground-belt', tx, ty: 0, dir: mouth[0], undergroundType: mouth[1] }] : [];
    });
    const alone = new Set(new BeltRoutingRule().validate(blueprint(row.length, 1, entities), catalog).flatMap(({ entityIds }) => entityIds!));
    expect(entities.map((_, index) => (alone.has(index + 1) ? '-' : '+')).join('')).toBe(joined);
  });

  // `[` is open to the west, `]` to the east, `n` to the north.
  it.each([['[..]', '++'], ['[[]]', '-++-'], ['[][]', '++++'], ['[n.]', '+-+'], ['[].]', '++-'], ['[.[.]', '-++'], [`[${'.'.repeat(9)}]`, '++'], [`[${'.'.repeat(10)}]`, '--']])(
    'pipes %s', (row, joined) => {
      const sides: Record<string, CardinalDir> = { '[': 'W', ']': 'E', n: 'N' };
      const entities = [...row].flatMap((mark, tx) => (sides[mark] ? [{ prototypeId: 'pipe-to-ground', tx, ty: 0, dir: sides[mark] }] : []));
      const alone = new Set(new FluidRoutingRule().validate(blueprint(row.length, 1, entities), catalog)
        .filter(({ code }) => code === 'UNDERGROUND_PIPE_PAIR').flatMap(({ entityIds }) => entityIds!));
      expect(entities.map((_, index) => (alone.has(index + 1) ? '-' : '+')).join('')).toBe(joined);
    });
});

describe('The belt of an external port goes the same way as the port', () => {
  const check = (dir: CardinalDir, side: PortSpec['side'], output: boolean) => {
    const own = [port('p', 'iron-plate', 1, side, 1)];
    const bp = blueprint(3, 3, [{ prototypeId: 'transport-belt', tx: side === 'left' ? 0 : side === 'right' ? 2 : 1, ty: side === 'top' ? 0 : side === 'bottom' ? 2 : 1, dir }],
      output ? { outputs: own } : { inputs: own });
    return new BeltRoutingRule().validate(bp, catalog).map(({ code, severity }) => `${severity}:${code}`);
  };
  it.each([['top', 'N'], ['right', 'E'], ['bottom', 'S'], ['left', 'W']] as const)('port %s', (side, out) => {
    for (const dir of ['N', 'E', 'S', 'W'] as const) {
      expect(check(dir, side, true), `output ${dir}`).toEqual(dir === out ? [] : ['error:BELT_PORT_DIRECTION']);
      // A belt that turns right past the edge accepts from the player.
      expect(check(dir, side, false), `input ${dir}`).toEqual(dir === out ? ['error:BELT_PORT_DIRECTION'] : []);
    }
  });
});

describe('Fluids: cracking and port rates', () => {
  const plant = 'chemical-plant';
  const node = (recipeId: string, inputs: Array<[string, number]>, outputs: Array<[string, number]>): ProductionNode => {
    const flows = (list: Array<[string, number]>) => list.map(([itemId, ratePerSec]) => ({ itemId, ratePerSec, isFluid: true }));
    return { id: recipeId, recipeId, machineId: plant, exactMachineCount: 1, ceilMachineCount: 1, inputs: flows(inputs), outputs: flows(outputs) };
  };
  /** Heavy oil from a port on the left goes by pipe along row 0 to cracking and to lubricant; other inputs do not matter to the rule. */
  const shared = (supply: number, lubricant: number, controlled: boolean, wired = controlled, above = 20) => {
    const facing = (recipeId: string) => {
      const boxes = (dir: CardinalDir) => getActiveFluidPorts(catalog.getEntity(plant), catalog.getRecipe(recipeId), dir).find(({ itemId }) => itemId === 'heavy-oil')!;
      const dir = (['N', 'E', 'S', 'W'] as const).find((own) => boxes(own).side === 'N')!;
      return { dir, dx: boxes(dir).dx };
    };
    const [cracker, maker] = [facing('heavy-oil-cracking'), facing('lubricant')];
    const entities: Array<Omit<PlacedEntity, 'id'>> = [
      { prototypeId: plant, tx: 1, ty: 1, dir: cracker.dir, recipeId: 'heavy-oil-cracking', ...(controlled && { controlBehavior: {
        circuit_enabled: true, circuit_condition: { first_signal: { type: 'fluid', name: 'heavy-oil' }, constant: above, comparator: '>' }
      } }) },
      { prototypeId: plant, tx: 5, ty: 1, dir: maker.dir, recipeId: 'lubricant' },
      // The pipe leads only to the heavy oil ports: the neighbouring water input has no pipe.
      ...Array.from({ length: 6 + maker.dx }, (_, tx) => ({ prototypeId: 'pipe', tx, ty: 0, dir: 'N' as const })).filter(({ tx }) => tx <= 1 + cracker.dx || tx >= 5)
    ];
    const last = 1 + cracker.dx;
    if (last < 3) entities.push({ prototypeId: 'pipe-to-ground', tx: last + 1, ty: 0, dir: 'W' }, { prototypeId: 'pipe-to-ground', tx: 4, ty: 0, dir: 'E' });
    else entities.push({ prototypeId: 'pipe', tx: 4, ty: 0, dir: 'N' });
    return blueprint(9, 5, entities, {
      inputs: [port('heavy', 'heavy-oil', supply, 'left', 0, true)], ...(wired && { wires: [[3, 1, 1, 1]] }),
      production: [node('heavy-oil-cracking', [['heavy-oil', supply - lubricant], ['water', 1]], [['light-oil', 1]]), node('lubricant', [['heavy-oil', lubricant]], [['lubricant', lubricant]])]
    });
  };
  const codes = (bp: SpatialBlueprintIR) => new FluidBalanceRule().validate(bp, catalog).map(({ code, severity }) => `${severity}:${code}`);

  it('cracking without a condition that can take the lubricant share is an error', () => {
    const bp = shared(12.5, 7.5, false);
    expect(codes(bp), renderGridToAscii(bp, catalog)).toEqual(['error:FLUID_CRACKING_UNCONTROLLED']);
    expect(codes(shared(12.5, 7.5, true))).toEqual([]);
    // A condition without a wire sees no signal.
    expect(codes(shared(12.5, 7.5, true, false))).toEqual(['error:FLUID_CRACKING_UNCONTROLLED']);
  });

  it('a condition on a fluid that is also handed out must leave most of the pipe: the player\'s tank always holds a small threshold', () => {
    const open = (above: number) => ({ ...shared(12.5, 7.5, true, true, above), outputs: [port('out', 'heavy-oil', 1, 'top', 0, true)] });
    expect(codes(open(20))).toEqual(['error:FLUID_CRACKING_UNCONTROLLED']);
    expect(codes(open(80))).toEqual([]);
  });

  it('stays silent when there is enough fluid for cracking at full speed too, and when the lubricant share is small', () => {
    expect(codes(shared(40, 12, false))).toEqual([]);
    expect(codes(shared(12.5, 2.3, false))).toEqual([]);
    // The limit is measured: 0.22 gives 103 % of the lubricant plan, 0.24 gives 94 %.
    expect(codes(shared(12.5, 3, false))).toEqual(['error:FLUID_CRACKING_UNCONTROLLED']);
  });

  it('a "less than" condition does not hold cracking back', () => {
    const bp = shared(12.5, 7.5, true);
    bp.entities[0]!.controlBehavior!.circuit_condition!.comparator = '<';
    expect(codes(bp)).toEqual(['error:FLUID_CRACKING_UNCONTROLLED']);
  });

  it('fluid ports give no more than the plan leaves', () => {
    const make = (rate: number, brought = 0) => blueprint(1, 1, [], {
      outputs: [port('out', 'petroleum-gas', rate, 'top', 0, true)], ...(brought && { inputs: [port('in', 'petroleum-gas', brought, 'left', 0, true)] }),
      production: [node('advanced-oil-processing', [['crude-oil', 20]], [['petroleum-gas', 11]]), node('sulfur', [['petroleum-gas', 1.1]], [])]
    });
    expect(codes(make(9.9))).toEqual([]);
    expect(codes(make(19.8))).toEqual(['error:FLUID_PORT_RATE']);
    expect(codes(make(19.8, 9.9))).toEqual([]);
    expect(createStampValidation().run(make(19.8), catalog).map(({ code }) => code)).toContain('FLUID_PORT_RATE');
  });

  // Lubricant 3 + heavy oil 3 (yellow): on the stand the heavy oil port got 0 % of plan, because the lubricant plant takes
// it at full speed.
  it('a recipe with spare speed takes the port fluid: a warning, and the live search splits such a request', async () => {
    const intent = (targets: Record<string, number>): ProductionIntent => ({
      layoutMode: 'compact-factory', targets: Object.entries(targets).map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })),
      options: { gameVersion: 'vanilla-2.0', outputMode: 'blueprint-book', modulePreset: 'none', optimizationProfile: 'compact', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2 }
    });
    const solve = (own: ProductionIntent) => new LinearProductionSolver().solve(own, catalog);
    const both = await solve(intent({ 'heavy-oil': 3, lubricant: 3 }));
    expect(starvedFluids(both, catalog)).toEqual(['heavy-oil']);
    expect(starvedFluids(await solve(intent({ 'petroleum-gas': 15, 'plastic-bar': 1.5 })), catalog)).toEqual([]);
    // Small port share: cracking without a condition takes all the fluid at full speed (stand: robot frames + light oil gave
// 0 % of oil).
    expect(starvedFluids(await solve(intent({ 'light-oil': 1, battery: 0.5 })), catalog)).toEqual(['light-oil']);
    expect(starvedFluids(await solve(intent({ 'light-oil': 3, battery: 0.3 })), catalog)).toEqual([]);

    const wanted = intent({ 'heavy-oil': 3, lubricant: 3 });
    // Exactly this blueprint failed on the stand.
    const joint = new FactorySearch({ intent: wanted, catalog, prototypes: rowLibrary.prototypes, searcher: jointSearcher, validation: createStampValidation(),
      graphs: [both], budget: { left: 60_000 }, steps: 8_000, seeds: [3, 9, 24], label: 'joint' }).run()!;
    expect(codes(joint.blueprint), renderGridToAscii(joint.blueprint, catalog)).toEqual(['warning:FLUID_PORT_STARVED']);

    const { spatial } = (await createRowSearchStrategy({ budget: 60_000 }).compose({ intent: wanted, catalog, solve: async (own) => solve(own) }))!;
    const ascii = renderGridToAscii(spatial, catalog);
    expect(spatial.entities.filter(({ recipeId }) => recipeId === 'advanced-oil-processing'), ascii).toHaveLength(2);
    expect(createStampValidation().run(spatial, catalog).filter(({ code, severity }) => severity === 'error' || code.startsWith('FLUID_')), ascii).toEqual([]);
  });
});
