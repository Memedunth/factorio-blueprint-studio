import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, renderGridToAscii, rowLibrary } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import { buildFluidNetwork } from '../../packages/engine/src/grid/fluidNetwork';
import { emitBlueprint, EmitError } from '../../packages/engine/src/rows/emit';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { rebuild } from '../../packages/engine/src/rows/replay';
import type { FluidReserve } from '../../packages/engine/src/rows/replay';
import type { RowLibraryEntry } from '../../packages/engine/src/rows/rowLibrary';
import { fluidReserves } from '../../packages/engine/src/rows/search/fluidReserves';
import { rowStripsOf } from '../../packages/engine/src/rows/seam';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import type { WorkshopBuild } from '../../packages/engine/src/rows/workshopFactory';
import { workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { withRate } from '../../tools/row-composer/src/gate/campaign';
import { candidateEntry } from '../../tools/row-composer/src/library';
import type { FixtureTruth } from '../../tools/fixture-gen/src/fixtures';
import { FLUID_RESERVES, problemFor, readPlacement, splitId } from '../../tools/row-composer/src/problem';

/**
 * Fluid reserve (`StoredPlacement.reserves`). Heavy oil cracking in the electric engine workshop runs only while the
 * lubricant pipe holds more than 20 units: without the condition it ate the lubricant's oil, and yellow `utility`
 * deadlocked on the stand. Whether the condition unblocks the workshop in the game is decided by the stand, not by this
 * test.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const workshopId = 'utility0.25-yellow-branches--flying-robot-frame.electric-engine-unit';
const cracking = 'heavy-oil-cracking';
const sha = (bp: WiredBlueprint) => createHash('sha256').update(codec.encode(exportable(bp, catalog), catalog)).digest('hex');
const errorsOf = (bp: WiredBlueprint) => createStampValidation().run(bp, catalog).filter(({ severity }) => severity === 'error');
const condition = {
  circuit_enabled: true,
  circuit_condition: { first_signal: { type: 'fluid', name: 'lubricant' }, constant: 20, comparator: '>' }
};

function stack(entry: RowLibraryEntry, copies: number): WorkshopBuild {
  const unit = workshopUnits({ ...rowLibrary, entries: [entry] })[0]!;
  return assembleWorkshops(Array(copies).fill(unit), withRate(unit, copies * unit.rate), catalog, rowLibrary.prototypes, copies > 1);
}

async function workshop(reserves?: readonly FluidReserve[]): Promise<WiredBlueprint> {
  const stored = readPlacement(workshopId)!;
  const { scenario, workshop: part } = splitId(workshopId);
  const problem = await problemFor(scenario, catalog, stored.share, stored.orePorts, part);
  const { placement, routing } = rebuild(stored, problem, catalog);
  return emitBlueprint(problem, placement, routing, catalog, workshopId, reserves);
}

/** Recipes of the machines with which the pipe is in one fluid network. */
function recipesOnPipe(bp: WiredBlueprint, pipe: number): string[] {
  const { nodes, machines } = buildFluidNetwork(bp, catalog);
  const next = new Map<number, number[]>();
  const link = (a: number, b: number) => void next.set(a, [...(next.get(a) ?? []), b]);
  for (const node of nodes) for (const other of node.forward) {
    link(node.entity.id, other.entity.id);
    link(other.entity.id, node.entity.id);
  }
  const seen = new Set([pipe]);
  for (const id of seen) for (const other of next.get(id) ?? []) seen.add(other);
  return [...new Set(machines.filter(({ node }) => seen.has(node.entity.id)).map(({ machine }) => machine.recipeId!))].sort();
}

describe('Fluid reserve in a row workshop', () => {
  let entry: RowLibraryEntry;
  let single: WorkshopBuild;
  beforeAll(async () => {
    entry = await candidateEntry({ scenario: 'utility0.25-yellow-branches', kind: 'stack' }, catalog);
    single = stack(entry, 1);
  });

  it('the condition is only on the cracking of the electric engine workshop, the wire goes from the lubricant pipe through an existing pole', () => {
    const { blueprint } = single;
    expect([blueprint.width, blueprint.height, blueprint.entities.length]).toEqual([22, 276, 2037]);
    const gated = blueprint.entities.filter(({ controlBehavior }) => controlBehavior);
    const block = single.composed!.blueprint.composition!.blocks.find(({ id }) => id.includes('electric-engine-unit'))!;
    const ascii = renderGridToAscii(blueprint, catalog).split('\n').slice(block.ty, block.ty + block.height).join('\n');
    console.log(ascii);
    expect(gated.map(({ recipeId, controlBehavior }) => [recipeId, controlBehavior]), ascii).toEqual([[cracking, condition]]);
    expect(gated[0]!.ty >= block.ty && gated[0]!.ty < block.ty + block.height, ascii).toBe(true);
    expect(blueprint.entities.filter(({ recipeId }) => recipeId === cracking)).toHaveLength(3);

    const wires = blueprint.wires!;
    expect(wires).toHaveLength(2);
    const byId = new Map(blueprint.entities.map((entity) => [entity.id, entity]));
    const [[pipe, , poleIn], [poleOut, , machine]] = wires as [typeof wires[number], typeof wires[number]];
    expect([byId.get(pipe)!.prototypeId, byId.get(poleIn)!.prototypeId, poleOut, machine], ascii)
      .toEqual([rowLibrary.prototypes.pipe, rowLibrary.prototypes.pole, poleIn, gated[0]!.id]);
    expect(wires.every(([, from, , to]) => from === 1 && to === 1)).toBe(true);
    expect(recipesOnPipe(blueprint, pipe), ascii).toEqual(['electric-engine-unit', 'lubricant']);
    expect(errorsOf(blueprint), ascii).toEqual([]);
  });

  it('the codec keeps wires and the condition without loss', () => {
    const exported = exportable(single.blueprint, catalog);
    const text = codec.encode(exported, catalog);
    const decoded = codec.fromDto(codec.decode(text), catalog);
    expect(decoded.entities.map(({ id, controlBehavior }) => [id, controlBehavior]).filter(([, behavior]) => behavior))
      .toEqual(single.blueprint.entities.filter(({ controlBehavior }) => controlBehavior).map(({ id }) => [id, condition]));
    expect(decoded.wires!.filter(([, connector]) => connector !== 5)).toEqual(single.blueprint.wires);
    expect(codec.encode(decoded, catalog)).toBe(text);
  });

  it('without the `reserves` field — the same bytes that failed the stand', () => {
    const plain = structuredClone(entry);
    for (const { placement } of plain.workshops) delete placement.reserves;
    const { blueprint } = stack(plain, 1);
    expect(blueprint.wires).toBeUndefined();
    expect(sha(blueprint).slice(0, 8)).toBe('df6a9d91');
    expect(renderGridToAscii(blueprint, catalog)).toBe(renderGridToAscii(single.blueprint, catalog));
    // The validator sees this now too.
    expect(errorsOf(blueprint).map(({ code }) => code)).toEqual(['FLUID_CRACKING_UNCONTROLLED']);
    expect(sha(single.blueprint)).toBe('eac5ac045d242c086f83f72166a6d759f5a3c3366f33733fe1efaf08d9a9dc75');
  });

  it('in a stack of two copies each has its own wires within its own strip', () => {
    const { blueprint, groupOfBlock } = stack(entry, 2);
    const strips = rowStripsOf(blueprint, groupOfBlock);
    const byId = new Map(blueprint.entities.map((entity) => [entity.id, entity]));
    const owners = blueprint.wires!.map(([from, , to]) => [from, to].map((id) =>
      strips.findIndex(({ top, bottom }) => byId.get(id)!.ty >= top && byId.get(id)!.ty < bottom)));
    expect(owners).toEqual([[0, 0], [0, 0], [1, 1], [1, 1]]);
    expect(blueprint.entities.filter(({ controlBehavior }) => controlBehavior)).toHaveLength(2);
    expect(errorsOf(blueprint)).toEqual([]);
  });

  // The wire and condition format is checked against `doc-html/runtime-api.json` 2.1.25 (`AssemblingMachineBlueprintControlBehavior`,
  // `CircuitCondition`, `BlueprintWire`) and `oil-and-circuit.txt`. The game captures its own reference (`fixtures:gen -- --set circuit`).
  const fixture = new URL('../fixtures/a4-2-3b-circuit.txt', import.meta.url);
  it('the condition has the same fields as the pump condition in the game reference', () => {
    const { blueprint } = codec.decode(readFileSync(new URL('../fixtures/oil-and-circuit.txt', import.meta.url), 'utf8').trim());
    const pump = blueprint.entities.find(({ name }) => name === 'pump')!;
    const sorted = (value: object) => Object.keys(value).sort();
    const game = pump.control_behavior!;
    expect(sorted(game)).toEqual(sorted(condition));
    expect(sorted(game.circuit_condition!)).toEqual(sorted(condition.circuit_condition));
    expect(game.circuit_condition!.first_signal!.type).toBe('fluid');
    expect(blueprint.wires!.map(([, from, , to]) => [from, to])).toEqual([[1, 1]]);
  });

  it.runIf(existsSync(fixture))('game reference `a4-2-3b-circuit`: the same fields, and the pipe sends its own content, not the whole network', () => {
    const { blueprint } = codec.decode(readFileSync(fixture, 'utf8').trim());
    const number = (name: string) => blueprint.entities.filter((entity) => entity.name === name).map(({ entity_number: own }) => own);
    const [plant] = blueprint.entities.filter(({ name }) => name === 'chemical-plant');
    expect(plant!.control_behavior).toEqual(condition);
    const ends = blueprint.wires!.filter(([, connector]) => connector !== 5);
    expect(ends).toHaveLength(2);
    expect(ends.every(([, from, , to]) => from === 1 && to === 1)).toBe(true);
    const wired = new Set(ends.flatMap(([from, , to]) => [from, to]));
    expect([number('chemical-plant'), number('medium-electric-pole')].flat().every((own) => wired.has(own))).toBe(true);
    expect(number('pipe').filter((own) => wired.has(own))).toHaveLength(1);
    const truth = JSON.parse(readFileSync(new URL('../fixtures/a4-2-3b-circuit.json', import.meta.url), 'utf8')) as FixtureTruth;
    expect(truth.circuitLevels!.map(({ signal, plantDisabled }) => [signal, plantDisabled])).toEqual([[15, true], [45, false]]);
  });

  it('a direct wire if the pipe is in reach; a reserve without a pipe or recipe, or with a second condition, is an error', async () => {
    const direct = await workshop([{ fluid: 'heavy-oil', recipe: cracking, above: 5 }]);
    expect(direct.wires).toHaveLength(1);
    const ends = direct.wires!.flatMap(([from, , to]) => [from, to]).map((id) => direct.entities.find((entity) => entity.id === id)!);
    expect([ends[0]!.prototypeId, ends[1]!.recipeId]).toEqual([rowLibrary.prototypes.pipe, cracking]);
    expect(errorsOf(direct).filter(({ code }) => code === 'CIRCUIT_WIRE')).toEqual([]);
    const lubricant = { fluid: 'lubricant', recipe: cracking, above: 20 };
    await expect(workshop([{ ...lubricant, fluid: 'crude-oil-2' }])).rejects.toThrow(EmitError);
    await expect(workshop([{ ...lubricant, recipe: 'coal-liquefaction' }])).rejects.toThrow(EmitError);
    await expect(workshop([lubricant, { ...lubricant, above: 30 }])).rejects.toThrow(EmitError);
  });

  it('the record and the tool table match', () => {
    for (const [id, reserves] of Object.entries(FLUID_RESERVES)) expect(readPlacement(id)?.reserves).toEqual(reserves);
  });

  /**
   * Starvation guard: a fluid that a workshop makes is taken both by cracking (its outputs are by-products of the same
   * producer) and by another recipe. The other recipe's share of up to 0.25 is an empirical limit, not a proven one: red
   * `utility` with 0.187 passed the stand without a condition, yellow with 0.867 deadlocked. Above the limit the
   * placement must have a reserve.
   */
  it('the live search gives a reserve to exactly those workshops that have it written by hand', () => {
    for (const { id, workshops } of [...rowLibrary.entries.filter((own) => own.id !== entry.id), entry]) for (const { id: part, graph, placement } of workshops) {
      expect(fluidReserves(graph), `${id}/${part}`).toEqual(placement.reserves ?? []);
    }
  });

  it('a fluid or product sent outside is guarded by the level of the most shared fluid', () => {
    const flow = (itemId: string, ratePerSec: number) => ({ itemId, ratePerSec, isFluid: true });
    const step = (recipeId: string, inputs: ReturnType<typeof flow>[], outputs: ReturnType<typeof flow>[]) =>
      ({ id: recipeId, recipeId, machineId: 'chemical-plant', exactMachineCount: 1, ceilMachineCount: 1, inputs, outputs });
    const nodes = [
      step('advanced-oil-processing', [flow('crude-oil', 40)], [flow('heavy-oil', 10), flow('light-oil', 18), flow('petroleum-gas', 22)]),
      step(cracking, [flow('heavy-oil', 5)], [flow('light-oil', 4)]), step('lubricant', [flow('heavy-oil', 5)], [flow('lubricant', 5)])
    ];
    const out = (itemId: string) => ({ id: itemId, fromNodeId: itemId, toNodeId: 'FINAL_OUTPUT', itemId, ratePerSec: 5, isFluid: true });
    expect(fluidReserves({ nodes, edges: [] })).toEqual([{ fluid: 'lubricant', recipe: cracking, above: 20 }]);
    expect(fluidReserves({ nodes, edges: [out('lubricant')] })).toEqual([{ fluid: 'heavy-oil', recipe: cracking, above: 80 }]);
    expect(fluidReserves({ nodes: nodes.slice(0, 2), edges: [out('heavy-oil')] })).toEqual([{ fluid: 'heavy-oil', recipe: cracking, above: 80 }]);
  });

  it('cracking does not share a fluid with a recipe that needs more than a quarter of it, without a reserve', () => {
    const shares: string[] = [];
    for (const { id, workshops } of [...rowLibrary.entries.filter((own) => own.id !== entry.id), entry]) for (const { id: part, graph: { nodes }, placement } of workshops) {
      for (const maker of nodes.filter(({ outputs }) => outputs.length > 1)) for (const { itemId } of maker.outputs.filter(({ isFluid }) => isFluid)) {
        const byproducts = new Set(maker.outputs.map((flow) => flow.itemId));
        const made = nodes.flatMap(({ outputs }) => outputs).filter((flow) => flow.itemId === itemId).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
        const users = nodes.filter((node) => node !== maker && node.inputs.some((flow) => flow.itemId === itemId));
        const crackers = users.filter(({ outputs }) => outputs.every((flow) => byproducts.has(flow.itemId)));
        for (const cracker of crackers) for (const other of users.filter((node) => !crackers.includes(node))) {
          const share = other.inputs.find((flow) => flow.itemId === itemId)!.ratePerSec / made;
          const reserved = !!placement.reserves?.some(({ fluid, recipe }) => recipe === cracker.recipeId && other.outputs.some((flow) => flow.itemId === fluid));
          shares.push(`${id}/${part} ${other.recipeId} ${share.toFixed(3)}${reserved ? ' reserved' : ''}`);
          expect(share <= 0.25 || reserved, shares.at(-1)).toBe(true);
        }
      }
    }
    // Dense factories follow the same rule (above); by name, only the stacks.
    const dense = new Set(rowLibrary.entries.flatMap(({ id, factory }) => (factory?.columns ? [id] : [])));
    expect(shares.filter((line) => !dense.has(line.split('/')[0]!))).toEqual([
      'research1-red-compact/utility-science-pack.flying-robot-frame lubricant 0.187',
      'utility-pack-red-compact/flying-robot-frame lubricant 0.187',
      'utility0.25-yellow-branches/flying-robot-frame.electric-engine-unit lubricant 0.867 reserved'
    ]);
  });
});
