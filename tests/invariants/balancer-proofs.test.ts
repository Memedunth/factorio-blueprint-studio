import { balancers } from '@fbs/data';
import { describe, expect, it } from 'vitest';
import { BalancerSimulation, maximumFlow, portSets, readNetwork } from '../support/balancerModel.js';

const precision = 1e-6;
const states = [['empty', false], ['jammed', true]] as const;
const belts = (count: number, set: readonly number[]) => Float64Array.from({ length: count }, (_, port) => set.includes(port) ? 1 : 0);
const sum = (flows: Float64Array) => flows.reduce((total, flow) => total + flow, 0);
const spread = (flows: Float64Array) => Math.max(...flows) - Math.min(...flows);

/**
 * Every promise of `BalancerDesign`, over all sets of full inputs and open outputs, from empty belts and from jammed ones. The
 * upper bound is the maximum flow over the belts of the design.
 */
describe.each(balancers)('balancer $id', (design) => {
  const network = readNetwork(design);
  const simulation = new BalancerSimulation(network);
  const everyInput = portSets(design.inputs);
  const everyOutput = portSets(design.outputs);
  const all = everyOutput.at(-1)!;

  it('gives every output an equal share for every set of full inputs', () => {
    const whole = belts(design.outputs, all);
    for (const [state, jammed] of states) for (const set of everyInput) {
      simulation.run(belts(design.inputs, set), whole, jammed);
      expect(spread(simulation.delivered), `${state}, inputs ${set}`).toBeLessThan(precision);
      if (set.length === design.inputs) expect(sum(simulation.delivered)).toBeCloseTo(Math.min(design.inputs, design.outputs), 5);
    }
  });

  it('gives every output an equal share of inputs that are only partly full', () => {
    for (let pattern = 1; pattern <= 24; pattern++) {
      const supply = Float64Array.from({ length: design.inputs }, (_, port) => (port * 7 + pattern * (port + 3)) % 11 / 10);
      simulation.run(supply, belts(design.outputs, all), false);
      expect(spread(simulation.delivered), `inputs ${supply.join()}`).toBeLessThan(precision);
    }
  });

  it('draws its inputs as evenly as it says', () => {
    const full = belts(design.inputs, everyInput.at(-1)!);
    let widest = 0;
    for (const [, jammed] of states) for (const set of everyOutput) {
      simulation.run(full, belts(design.outputs, set), jammed);
      widest = Math.max(widest, spread(simulation.drawn));
    }
    expect(widest < precision).toBe(design.evenInputs);
  });

  it('passes as much as it says for every set of full inputs and open outputs', () => {
    let worstOpen = 1;
    let worstAny = 1;
    for (const from of everyInput) {
      const supply = belts(design.inputs, from);
      for (const to of everyOutput) {
        const possible = Math.min(from.length, to.length);
        const limit = maximumFlow(network, from, to);
        if (design.throughputUnlimited && limit !== possible) expect.fail(`belts from ${from} to ${to} carry only ${limit}`);
        for (const [state, jammed] of states) {
          simulation.run(supply, belts(design.outputs, to), jammed);
          const passed = sum(simulation.delivered);
          if (passed > limit + precision) expect.fail(`${state}, ${from} → ${to}: ${passed} is more than the belts carry`);
          worstAny = Math.min(worstAny, passed / possible);
          if (to.length === design.outputs) worstOpen = Math.min(worstOpen, passed / possible);
        }
      }
    }
    if (design.throughputUnlimited) expect(worstAny).toBeGreaterThan(1 - precision);
    else expect(worstAny).toBeLessThan(1 - precision);
    // Stated numbers are rounded down to a tenth of a percent.
    for (const [actual, stated] of [[worstOpen, design.worstOpen!], [worstAny, design.worstAny!]] as const) {
      expect(stated).toBeLessThanOrEqual(actual + precision);
      expect(stated).toBeGreaterThan(actual - 0.0011);
    }
  }, 120_000);
});
