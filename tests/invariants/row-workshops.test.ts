import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, renderGridToAscii } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import { asCompactBlueprint } from '../../packages/engine/src/assemblers/compactBlueprint';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { composeFactory } from '../../packages/engine/src/rows/factory';
import { stackRowPlan } from '../../packages/engine/src/rows/rowPlan';
import { buildRowProblem } from '../../packages/engine/src/rows/model';
import { relabel } from '../../packages/engine/src/rows/relabel';
import { rebuild } from '../../packages/engine/src/rows/replay';
import { buildCase, standCase } from '../../tools/row-composer/src/gate/cases';
import { buildFactory } from '../../tools/row-composer/src/gate/copies';
import { gateContext } from '../../tools/row-composer/src/gate/gate';
import { solveRequest } from '../../tools/row-composer/src/gate/plan';
import { blueprintSha } from '../../tools/row-composer/src/gate/run';
import { scenarioById } from '../../tools/row-composer/src/problem';
import { stackedRowLibrary } from '../support/stackedRowLibrary';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const validate = (bp: WiredBlueprint) => {
  expect(createStampValidation().run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
};

describe('nominal graphs and port plans of workshops', () => {
  it('scales a whole record without changing entities, the number of installed machines or bytes', async () => {
    const context = await gateContext(catalog);
    for (const entry of stackedRowLibrary.entries.filter(({ kind }) => kind === 'whole')) {
      const { blueprint } = await buildCase({ id: entry.id, title: entry.id, request: { id: entry.id, group: 'scoreboard', intent: scenarioById(entry.id).intent } }, context);
      const before = structuredClone(blueprint);
      for (const load of [0.25, 0.5, 0.75]) {
        const scaled = relabel(blueprint, load);
        validate(scaled);
        expect(blueprintSha(scaled, catalog)).toBe(entry.expect.sha256);
        expect(scaled.entities).toBe(blueprint.entities);
        expect(scaled.outputs[0]!.ratePerSec).toBeCloseTo(load * entry.nominal.rate);
        for (const [i, node] of scaled.production!.entries()) {
          const nominal = blueprint.production![i]!;
          expect(node.exactMachineCount).toBeCloseTo(nominal.exactMachineCount * load);
          expect(node.ceilMachineCount).toBe(nominal.ceilMachineCount);
          expect(node.outputs[0]!.ratePerSec).toBeCloseTo(nominal.outputs[0]!.ratePerSec * load);
        }
      }
      expect(blueprint).toEqual(before);
      expect(() => relabel(blueprint, NaN)).toThrow(RangeError);
      expect(() => relabel(blueprint, 1.01)).toThrow(RangeError);
    }
  });

  it('scales stacks, link flows, fluids and the total plan separately', async () => {
    const { built } = await buildCase(standCase('x-pu4-red'), await gateContext(catalog));
    const nominal = asCompactBlueprint(built.blueprint)!;
    const scaled = asCompactBlueprint(relabel(nominal, (id) => built.groupOfBlock.get(id) === 0 ? 0.75 : 0.5))!;
    validate(scaled);
    expect(scaled.outputs.map(({ ratePerSec }) => Number(ratePerSec.toFixed(6)))).toEqual([1.5, 1]);
    expect(scaled.composition.fluidGroups.length).toBeGreaterThan(0);
    for (const [index, group] of scaled.composition.fluidGroups.entries()) {
      const load = group.some(({ id }) => id.startsWith('g0-')) ? 0.75 : 0.5;
      group.forEach((port, i) => expect(port.ratePerSecond).toBeCloseTo(nominal.composition.fluidGroups[index]![i]!.ratePerSecond * load));
    }
    for (const [i, flow] of scaled.composition.beltFlows.entries()) {
      const load = [flow.source, flow.target].some(({ id }) => id.startsWith('g0-')) ? 0.75 : 0.5;
      expect(flow.rate).toBeCloseTo(nominal.composition.beltFlows[i]!.rate * load);
    }
    for (const [i, node] of scaled.production!.entries()) {
      expect(node.exactMachineCount).toBeCloseTo(nominal.production![i]!.exactMachineCount * 0.625);
    }
    expect(blueprintSha(scaled, catalog)).toBe(blueprintSha(nominal, catalog));
  });

  // In the automation 1 + EC 5 mix one EC workshop at 10.9/s is replaced by two small ones at 4.3/s.
  it.each([['nc-b1-ec-20', 2], ['nc-b3-auto1-mil1', 2], ['nc-b3-auto1-ec5', 3]] as const)('%s keeps every workshop and passes the codec', async (id, copies) => {
    const { blueprint, built, plan } = await buildCase(standCase(id), await gateContext(catalog));
    console.log(renderGridToAscii(blueprint, catalog));
    validate(blueprint);
    expect(built.copies).toHaveLength(copies);
    expect(built.copies.every(({ sha, recorded }) => sha === recorded)).toBe(true);
    for (const target of plan.targets) {
      const rate = blueprint.outputs.filter(({ itemId }) => itemId === target.itemId).reduce((sum, port) => sum + port.ratePerSec, 0);
      expect(rate).toBeCloseTo(target.rate);
    }
    const exported = exportable(blueprint, catalog);
    const decoded = codec.fromDto(codec.decode(codec.encode(exported, catalog)), catalog);
    const shape = (bp: WiredBlueprint) => bp.entities.map(({ prototypeId, tx, ty, dir, undergroundType }) =>
      [prototypeId, tx, ty, dir, undergroundType].join('/')).sort();
    expect(shape(decoded)).toEqual(shape(exported));
  });

  it('shows the output of a separated workshop in the block graph', async () => {
    const { units } = await gateContext(catalog);
    const unit = units.find(({ kind, product }) => kind === 'workshop' && product === 'electronic-circuit')!;
    const part = unit.workshop!;
    const record = unit.source.entry.workshops.find(({ id }) => id === part.id)!;
    const composed = composeFactory({
      intent: unit.source.intent, catalog, prototypes: stackedRowLibrary.prototypes, label: 'EC',
      partition: { workshops: [{ ...part, copies: 2 }], links: [] }, records: new Map([[part.id, record]])
    }, [part.id + '#0', part.id + '#1'], 1);
    const { plan } = stackRowPlan(composed, catalog);
    const outputs = plan.links.filter(({ toBlockId }) => toBlockId === 'FINAL_OUTPUT');
    expect(outputs).toHaveLength(2);
    expect(outputs.map(({ ratePerSec }) => ratePerSec)).toEqual(composed.blueprint.outputs.map(({ ratePerSec }) => ratePerSec));
    validate(composed.blueprint);
  });

  it('refuses before routing on incomplete links or wrong unit numbers', async () => {
    const context = await gateContext(catalog);
    // One EC copy gives one port for the three recorded PU slots (a splitter chain takes up to three ports to four slots); without a link the ports hang.
    const unit = context.units.find(({ id, kind }) => id === 'pu2-red-compact-d1' && kind === 'group')!;
    const recorded = unit.source.entry.partition!;
    const workshops = recorded.workshops.map((workshop) => ({ ...workshop, copies: 1 }));
    for (const [links, message] of [[recorded.links.map((link) => ({ ...link, belts: 1 })), /Unsupported link electronic-circuit/], [[], /Unconnected port electronic-circuit/]] as const) {
      let error: unknown;
      try { buildFactory([unit], catalog, { unit, partition: { workshops, links: [...links] } }); } catch (caught) { error = caught; }
      expect(error).toMatchObject({ reason: 'JOIN_UNSUPPORTED', detail: expect.stringMatching(message) as unknown });
    }
    const entry = stackedRowLibrary.entries.find(({ id }) => id === 'automation-pack-red-compact')!;
    const { built } = await buildCase(standCase(entry.id), context);
    const placement = structuredClone(entry.workshops[0]!.placement);
    placement.placement.rows[0]!.push(0);
    expect(() => rebuild(placement, built.problems[0]!, catalog)).toThrow(/does not match the row units/);
  });

  it.each(['sw-military-6', 'sw-military-7.83', 'sw-chemical-7.83'])('%s splits a wide feed without going beyond the lanes', async (id) => {
    const { intent } = standCase(id).request;
    const graph = await solveRequest(intent, catalog);
    const problem = buildRowProblem(graph, intent, catalog, stackedRowLibrary.prototypes, true, 1);
    for (const machine of problem.machines) for (const pin of machine.kind.solids) {
      expect(problem.nets[pin.net]?.id).toBe(pin.net);
      expect(Number.isFinite(pin.rate)).toBe(true);
    }
  });
});
