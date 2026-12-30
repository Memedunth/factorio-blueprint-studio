import { beforeAll, describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { PlacedEntity } from '@fbs/ir';
import {
  BlueprintCodec, buildCityBlockNetwork, buildStationModule, capDeciderBehavior, type CityBlockNetwork, type StationModule, type WiredBlueprint
} from '@fbs/engine';
import { openForFullLoad } from '../../packages/engine/src/railway/stationCircuits.js';
import { CircuitRule } from '../../packages/engine/src/validators/circuitRule.js';
import { siteNetworkRequest } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';

/** Unloading stops that open only while a full load fits (`openForFullLoad`), and the rule which stops of a field do. */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const workshop = (itemId: string, inputs: readonly string[]) => (id: string, ratePerSecond: number) => ({ id, itemId, ratePerSecond, inputs });
const cable = workshop('copper-cable', ['copper-plate']);
const chipsFromPlates = workshop('electronic-circuit', ['iron-plate', 'copper-plate']);
const chips = workshop('electronic-circuit', ['iron-plate', 'copper-cable']);
const inserters = workshop('inserter', ['iron-plate', 'iron-gear-wheel', 'electronic-circuit']);

type Condition = { first_signal: { name: string }; constant?: number; comparator?: string; compare_type?: string };
const conditionsOf = (entity: PlacedEntity) => (entity.controlBehavior!.decider_conditions as { conditions: Condition[] }).conditions;
/** What the decider lets through, as Factorio reads the list: `and` binds closer than `or`, `<` and 0 are the defaults. */
const opens = (conditions: readonly Condition[], signals: Record<string, number>) => {
  const groups: Condition[][] = [];
  for (const condition of conditions) if (condition.compare_type === 'and') groups.at(-1)!.push(condition); else groups.push([condition]);
  return groups.some((group) => group.every(({ first_signal: { name }, constant = 0, comparator = '<' }) => comparator === '≥' ? (signals[name] ?? 0) >= constant : (signals[name] ?? 0) < constant));
};
const changed = (before: WiredBlueprint, after: WiredBlueprint) => after.entities.filter((entity, index) => entity !== before.entities[index]);

describe('a stop that opens only while a full load fits', () => {
  let module: StationModule;
  let before: WiredBlueprint;
  beforeAll(async () => {
    const { modules, cell, stackSizes } = siteNetworkRequest([{ id: 'P', itemId: 'plastic-bar', ratePerSecond: 3, inputs: [] }], 'yellow');
    module = await buildStationModule(catalog, { intent: modules[0]!.intent, cell, stackSizes });
    before = module.blueprint;
  }, 120_000);

  it('reads its own chests or tanks with one wire and gets the room into every turn', () => {
    const inputs = module.stations.filter(({ mode }) => mode === 'unload');
    expect(inputs.map(({ itemId, buffer, perTrain }) => [itemId, buffer, perTrain]).sort()).toEqual([['coal', 14400, 2000], ['crude-oil', 100000, 50000], ['water', 100000, 50000]]);
    const turn = (station: string) => [...module.stations].sort((a, b) => a.place - b.place).findIndex((stop) => stop.station === station);
    for (const stop of inputs) {
      const after = openForFullLoad(catalog, before, stop);
      const [decider, ...others] = changed(before, after);
      expect(others).toEqual([]);
      const most = stop.isFluid ? 12500 : 12400;
      const plain = conditionsOf({ ...decider!, controlBehavior: capDeciderBehavior(module.layout.cap!, turn(stop.station)) });
      const room = { first_signal: { ...(stop.isFluid && { type: 'fluid' }), name: stop.itemId }, constant: most + 1, compare_type: 'and' };
      expect(conditionsOf(decider!)).toEqual([...plain.slice(0, 4), room, ...plain.slice(4), room]);
      // In all states of clock, block and stop: as before while a full load fits, closed otherwise.
      for (let k = 0; k < module.layout.cap!.periodTicks; k += 3) for (const c of [0, 1, 2]) for (const l of [1, 2]) {
        const signals = { 'signal-K': k, 'signal-C': c, 'signal-L': l };
        for (const [store, fits] of [[0, true], [most, true], [most + 1, false], [2 * most, false]] as const) {
          expect(opens(conditionsOf(decider!), { ...signals, [stop.itemId]: store })).toBe(fits && opens(plain, signals));
        }
      }
      expect(after.wires!.slice(0, before.wires!.length)).toEqual(before.wires);
      expect(after.wires).toHaveLength(before.wires!.length + 1);
      const [storeId, , target] = after.wires!.at(-1)!;
      expect(target).toBe(decider!.id);
      expect(catalog.getEntity(after.entities.find(({ id }) => id === storeId)!.prototypeId).category).toBe(stop.isFluid ? 'storage-tank' : 'container');
      expect(new CircuitRule().validate(after, catalog)).toEqual([]);
      const dto = codec.decode(codec.encode(after, catalog)).blueprint;
      expect(codec.decode(codec.encode(codec.fromDto({ blueprint: dto }, catalog), catalog)).blueprint).toEqual(dto);
      const written = dto.entities.map(({ control_behavior: behavior }) => (behavior as PlacedEntity['controlBehavior'])?.decider_conditions);
      expect(written).toContainEqual(decider!.controlBehavior!.decider_conditions);
    }
    // Coal, crude oil and water stand one behind another: each stop finds a store of its own.
    const all = inputs.reduce((bp, stop) => openForFullLoad(catalog, bp, stop), before);
    expect(new Set(all.wires!.slice(before.wires!.length).map(([store]) => store)).size).toBe(3);
  });

  it('refuses a stop without the circuit, without a store or with too small a store', () => {
    const coal = module.stations.find(({ itemId }) => itemId === 'coal')!;
    expect(() => openForFullLoad(catalog, before, { ...coal, station: 'Nowhere' })).toThrow('No stop named Nowhere');
    expect(() => openForFullLoad(catalog, before, { ...coal, itemId: 'stone' })).toThrow('0 columns of chests for stone');
    expect(() => openForFullLoad(catalog, before, { ...coal, perTrain: coal.buffer + 1 })).toThrow('does not fit');
    expect(() => openForFullLoad(catalog, { ...before, wires: [] }, coal)).toThrow('no circuit of a block cap');
  });
});

describe('which stops of a field open only for a full load', () => {
  const gated = ({ balance }: CityBlockNetwork) => balance.flows.filter(({ waitsForRoom }) => waitsForRoom).map(({ to }) => to.station).sort();
  const build = (...workshops: Parameters<typeof siteNetworkRequest>[0]) => buildCityBlockNetwork(catalog, siteNetworkRequest(workshops, 'yellow'));

  it('takes the inputs of four stops, but no block of two or three stops without a tour', { timeout: 120_000 }, async () => {
    const network = await build(cable('cable', 3), chips('chips', 1), inserters('ins', 1));
    // The cable and chips workshops work for `ins` alone, so the chips may wait at their loading stop.
    expect(gated(network)).toEqual(['Workshop ins electronic-circuit unload', 'Workshop ins iron-gear-wheel unload', 'Workshop ins iron-plate unload']);
    expect(gated(await build(chipsFromPlates('c', 3)))).toEqual([]);
  });

  it('takes the outside inputs of a supplier with a tour, but no stop of the tour', { timeout: 120_000 }, async () => {
    const network = await build(chipsFromPlates('EC', 6), inserters('i1', 1), inserters('i2', 5));
    expect(gated(network)).toEqual([
      'Workshop EC copper-plate unload', 'Workshop EC iron-plate unload', 'Workshop i1 iron-gear-wheel unload', 'Workshop i1 iron-plate unload',
      'Workshop i2 iron-gear-wheel unload', 'Workshop i2 iron-plate unload'
    ]);
    // Their trains stand at terminals outside: none of them starts at a workshop.
    for (const { from, waitsForRoom } of network.balance.flows) if (waitsForRoom) expect(from.station).toMatch(/^External /);
    expect(network.warnings.filter(({ severity }) => severity === 'error')).toEqual([]);
  });

  it('takes the input from a workshop that works for one stop alone, not from one that a tour serves', { timeout: 120_000 }, async () => {
    // Advanced circuits at 1/s: copper goes to the chips and to the last workshop in turns.
    const advanced = workshop('advanced-circuit', ['copper-plate', 'plastic-bar', 'electronic-circuit']);
    const network = await buildCityBlockNetwork(catalog, siteNetworkRequest([
      workshop('copper-plate', [])('Cu', 5), workshop('iron-plate', [])('Fe', 2), workshop('plastic-bar', [])('P', 2), chipsFromPlates('C', 2), advanced('R', 1)
    ], 'red'));
    const [plastic, iron] = ['Workshop R plastic-bar unload', 'Workshop C iron-plate unload'];
    expect(gated(network)).toContain(plastic);
    expect(gated(network)).toContain(iron);
    // The train with chips would hold up the copper tour in `C`, and that of the tour its other consumer.
    expect(gated(network).filter((station) => /electronic-circuit|copper-plate/.test(station) && !/^Workshop Cu/.test(station))).toEqual([]);
    expect(network.warnings.filter(({ severity }) => severity === 'error')).toEqual([]);
  });
});
