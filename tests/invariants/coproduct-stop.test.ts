import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, LinearProductionSolver, rowLibrary } from '@fbs/engine';
import type { CardinalDir, PortSpec, ProductionGraphIR, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { getActiveFluidPorts } from '../../packages/engine/src/grid/fluidGeometry';
import { steadySolve, stops } from '../../packages/engine/src/solvers/steadyPlan';
import { fluidReserves } from '../../packages/engine/src/rows/search/fluidReserves';
import { graphStop } from '../../packages/engine/src/solvers/coproductStop';
import { FluidBalanceRule } from '../../packages/engine/src/validators/fluidBalanceRule';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';

/**
 * By-product oil with nowhere to go. Red robot frames at 0.6/s and 1/s gave none on the stand: a port took the light
 * oil, cracking waited for a full pipe, there was not enough gas for accumulators, lubricant backed up, heavy oil
 * filled the factory and it stopped.
 */
const catalog = new VanillaCatalog();
const intentOf = (options: 'red' | 'yellow', targets: Record<string, number>): ProductionIntent => ({
  layoutMode: 'compact-factory', targets: Object.entries(targets).map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), options: OPTION_SETS[options]
});
const solve = (intent: ProductionIntent) => new LinearProductionSolver().solve(intent, catalog);
const surplus = ({ edges }: ProductionGraphIR) => edges.filter(({ toNodeId }) => toNodeId === 'SURPLUS_OUTPUT').map(({ itemId }) => itemId);
const crude = ({ rawInputs }: ProductionGraphIR) => rawInputs.find(({ itemId }) => itemId === 'crude-oil')!.ratePerSec;

describe('A by-product fluid with nowhere to go', () => {
  it.each([0.6, 1])('red robot frames %d/s: the solver plan stalls, its replacement cracks the leftover down to gas', async (rate) => {
    const intent = intentOf('red', { 'flying-robot-frame': rate });
    const plain = await solve(intent);
    expect(graphStop(plain)).toEqual({ recipeId: 'advanced-oil-processing', blocked: 'heavy-oil', leaking: ['light-oil'] });
    const steady = await steadySolve(solve, catalog)(intent);
    expect(stops(steady)).toBe(false);
    expect(surplus(steady)).toEqual(['petroleum-gas']);
    expect(steady.nodes.map(({ recipeId }) => recipeId)).toContain('heavy-oil-cracking');
    expect(crude(steady) / crude(plain)).toBeLessThan(1.03);
    // Heavy oil cracking waits only for lubricant, light oil cracking for nothing.
    expect(fluidReserves(steady).map(({ recipe, fluid }) => [recipe, fluid])).toEqual([['heavy-oil-cracking', 'lubricant']]);
  });

  it.each([
    ['yellow', { 'flying-robot-frame': 1 }], ['yellow', { lubricant: 4, 'electric-engine-unit': 0.2 }], ['red', { 'electric-engine-unit': 0.7 }],
    ['red', { 'utility-science-pack': 1 }], ['red', { battery: 0.5, 'light-oil': 1 }], ['yellow', { 'processing-unit': 1 }]
  ] as Array<['red' | 'yellow', Record<string, number>]>)('%s %o: the plan does not change', async (options, targets) => {
    const intent = intentOf(options, targets);
    expect(await steadySolve(solve, catalog)(intent)).toEqual(await solve(intent));
  });

  // Stand: yellow 0.1 + heavy oil 1/s gave 105 % and 142 % of plan, red 0.5 + light oil 1/s gave 108 % and 160 %, even with the port draining the pipe.
  it.each([
    ['yellow', { 'processing-unit': 0.1, 'heavy-oil': 1 }], ['red', { 'processing-unit': 0.5, 'light-oil': 1 }], ['yellow', { 'chemical-science-pack': 0.3, 'light-oil': 1 }]
  ] as Array<['red' | 'yellow', Record<string, number>]>)('%s %o: the only short fluid comes through one that is plentiful — the factory does not stall', async (options, targets) => {
    expect(graphStop(await solve(intentOf(options, targets)))).toBeUndefined();
  });

  // Stand, old plans: 102.3 % and 100.5 % after 36 000 s. Processing itself gives more gas than the plastic needs, and there is no cracking.
  it.each([['express-splitter'], ['exoskeleton-equipment']])('red %s 1/s: the port takes only the leftover gas — the plan stays', async (itemId) => {
    const intent = intentOf('red', { [itemId]: 1 });
    const plain = await solve(intent);
    expect(surplus(plain).sort()).toEqual(['light-oil', 'petroleum-gas']);
    expect(await steadySolve(solve, catalog)(intent)).toEqual(plain);
  });

  // Stand: sulfur 1/s next to a splitter gave 0 % of both; solid fuel from light oil displaced fuel from gas, lubricant 57 %.
  it.each([
    ['red', { 'express-splitter': 0.5, sulfur: 1 }], ['yellow', { lubricant: 10, 'rocket-fuel': 0.15 }]
  ] as Array<['red' | 'yellow', Record<string, number>]>)('%s %o: processing is starved by the neighbouring product — the plan is replaced', async (options, targets) => {
    const intent = intentOf(options, targets);
    expect(graphStop(await solve(intent))).toBeDefined();
    expect(stops(await steadySolve(solve, catalog)(intent))).toBe(false);
  });

  // Stand: 100.6 % of the exoskeleton and 128.9 % of rocket fuel; engines 100 % and solid fuel 183 %.
  it.each([
    ['red', { 'exoskeleton-equipment': 0.1, 'rocket-fuel': 0.5 }], ['yellow', { 'electric-engine-unit': 0.5, 'solid-fuel': 1 }]
  ] as Array<['red' | 'yellow', Record<string, number>]>)('%s %o: the second processing product does not stall it — the plan stays', async (options, targets) => {
    expect(graphStop(await solve(intentOf(options, targets)))).toBeUndefined();
  });

  // Stand, old plans: 0 % after 36 000 s.
  it.each([
    ['red', 'construction-robot'], ['red', 'rocket-silo'], ['yellow', 'express-splitter'], ['red', 'flying-robot-frame']
  ] as const)('%s %s 1/s: gas is topped up by cracking that gets no light oil from the port — the plan stalls', async (options, itemId) => {
    expect(graphStop(await solve(intentOf(options, { [itemId]: 1 })))).toEqual({ recipeId: 'advanced-oil-processing', blocked: 'heavy-oil', leaking: ['light-oil'] });
  });

  // Stand: the old composer on the solver plan produced not a single splitter — gas filled the factory before there was enough lubricant.
  it('the old composer also builds a plan that does not stall', async () => {
    const intent = intentOf('yellow', { 'express-splitter': 0.05 });
    expect(graphStop(await solve(intent))?.blocked).toBe('heavy-oil');
    const { trace } = await new EngineOrchestrator({ compact: { fastFirst: true } }).run(intent, catalog);
    expect(stops(trace.graph)).toBe(false);
    expect(surplus(trace.graph)).toEqual(['petroleum-gas']);
  }, 60_000);

  it('a main bus gets the plan that does not stall as well', async () => {
    const intent: ProductionIntent = { ...intentOf('yellow', { 'express-splitter': 0.1 }), layoutMode: 'main-bus' };
    expect(stops(await solve(intent))).toBe(true);
    const { trace, artifact } = await new EngineOrchestrator().run(intent, catalog);
    expect(stops(trace.graph)).toBe(false);
    expect(artifact.blueprintString).not.toBe('');
  }, 60_000);

  it('no library workshop played on the stand is considered dead', () => {
    for (const { id, workshops } of rowLibrary.entries) for (const { id: part, graph } of workshops) expect(graphStop(graph), `${id}/${part}`).toBeUndefined();
  });

  const cracked = async (intent: ProductionIntent, above: number, itemId = 'light-oil'): Promise<SpatialBlueprintIR> => {
    const { nodes, edges } = await solve(intent);
    const machine = catalog.getEntity('chemical-plant');
    const at = (dir: CardinalDir) => getActiveFluidPorts(machine, catalog.getRecipe('light-oil-cracking'), dir).find((box) => box.itemId === 'light-oil')!;
    const dir = (['N', 'E', 'S', 'W'] as const).find((own) => at(own).side === 'N')!;
    const outputs = edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT' || toNodeId === 'SURPLUS_OUTPUT').map((edge): PortSpec =>
      ({ id: edge.itemId, itemId: edge.itemId, isFluid: edge.isFluid, ratePerSec: edge.ratePerSec, laneCount: 1, side: edge.isFluid ? 'top' : 'right', offsetTile: edge.isFluid ? at(dir).dx : 1 }));
    return {
      id: 'stop', label: 'stop', width: 5, height: 5, inputs: [], outputs, production: nodes, wires: [[2, 1, 1, 1]], entities: [
        { id: 1, prototypeId: 'chemical-plant', tx: 0, ty: 1, dir, recipeId: 'light-oil-cracking', controlBehavior: {
          circuit_enabled: true, circuit_condition: { first_signal: { type: 'fluid', name: itemId }, constant: above, comparator: '>' }
        } },
        { id: 2, prototypeId: 'pipe', tx: at(dir).dx, ty: 0, dir: 'N' }
      ]
    };
  };
  const codes = (bp: SpatialBlueprintIR) => new FluidBalanceRule().validate(bp, catalog).filter(({ severity }) => severity === 'error').map(({ code }) => code);

  it('validator: cracking waiting for a full pipe that a port drains is an error', async () => {
    const frames = intentOf('red', { 'flying-robot-frame': 1 });
    expect(codes(await cracked(frames, 80))).toEqual(['FLUID_COPRODUCT_STOP']);
    // The condition on another fluid does not wait for the port.
    expect(codes(await cracked(frames, 20, 'petroleum-gas'))).toEqual([]);
    // Everything that processing gives has an outlet: cracking is allowed not to run.
    expect(codes(await cracked(intentOf('red', { 'electric-engine-unit': 0.7 }), 80))).toEqual([]);
  });
});
