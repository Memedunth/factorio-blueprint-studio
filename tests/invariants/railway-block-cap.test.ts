import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { MaterialRef, ProductionIntent } from '@fbs/ir';
import {
  BlueprintCodec, CAP_GAP_TICKS, CAP_WINDOW_TICKS, COMBINATOR_INPUT_GREEN, COMBINATOR_INPUT_RED, COMBINATOR_OUTPUT_GREEN, COMBINATOR_OUTPUT_RED,
  GREEN_CIRCUIT_CONNECTOR, RED_CIRCUIT_CONNECTOR, StationModuleError, buildStationModule, capClockBehavior, capCounterBehavior, capDeciderBehavior,
  capStopBehavior, createStampValidation,
  getEntityFootprint, sidingBlockCap, type RailDriveSide, type StationModuleRequest
} from '@fbs/engine';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios.js';

/**
 * Shared train limit of the stops of a siding (`blockCap.ts`) and the choice between the siding and the stop yard.
 * In Factorio 2.1.25 the stand runs these blueprints as they are (`npm run verify:rail-belts`).
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const refs = (...ids: string[]): MaterialRef[] => ids.map((itemId) => ({ itemId }));
const STACKS = {
  'iron-plate': 100, 'copper-plate': 100, 'electronic-circuit': 200, 'advanced-circuit': 200, 'processing-unit': 100, 'iron-gear-wheel': 100,
  'plastic-bar': 100, coal: 50, 'copper-cable': 200
};
const ask = (itemId: string, ratePerSecond: number, supplied: readonly MaterialRef[], drive: RailDriveSide, pitch = 100,
  options: ProductionIntent['options'] = OPTION_SETS.yellow, more: Partial<StationModuleRequest> = {}): StationModuleRequest => ({
  intent: { targets: [{ itemId, ratePerSecond }], options: { ...options, suppliedItems: supplied } }, cell: { drive, pitch }, stackSizes: STACKS, ...more
});
const red: ProductionIntent['options'] = { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'steel', assemblerTier: 3, outputMode: 'blueprint-book' };

describe('cap of a siding', () => {
  it('counts one train waiting in front of the first stop, if there is room, and one stop', () => {
    const s = 'stop';
    expect([[s], [undefined, s], [undefined, s, s, s, s], [undefined, undefined, s, s, s], [s, s, s, s, s], [undefined, s, undefined, s]]
      .map((order) => { const { waitingPlaces, stops, cap, circuit, periodTicks } = sidingBlockCap(order); return [waitingPlaces, stops, cap, circuit, periodTicks]; }))
      .toEqual([[0, 1, 1, false, 66], [1, 1, 2, false, 66], [1, 4, 2, true, 264], [1, 3, 2, true, 198], [0, 5, 1, true, 330], [1, 2, 2, false, 132]]);
    expect([CAP_WINDOW_TICKS, CAP_GAP_TICKS]).toEqual([30, 3]);
  });

  // Two stops on the shortest siding with room for two (no free place: cap 1), three and four stops with one free place.
  const CASES = (['right', 'left'] as const).flatMap((drive) => [
    { drive, stops: 2, request: ask('iron-gear-wheel', 2, refs('iron-plate'), drive, 80) },
    { drive, stops: 3, request: ask('electronic-circuit', 10, refs('iron-plate', 'copper-plate'), drive) },
    { drive, stops: 4, request: ask('processing-unit', 0.5, refs('electronic-circuit', 'advanced-circuit', 'sulfuric-acid'), drive) }
  ]);

  it.each(CASES)('$stops stops, $drive-hand: wires in reach, combinators powered, limits as designed', { timeout: 120_000 }, async ({ stops, request }) => {
    const module = await buildStationModule(catalog, request);
    const { blueprint, layout, stations } = module;
    expect(stations).toHaveLength(stops);
    expect(layout).toMatchObject({ layout: 'siding', reason: 'siding-admitted' });
    const cap = layout.cap!;
    expect(cap).toMatchObject({ stops, circuit: true, cap: cap.waitingPlaces + 1 });
    expect(cap.cap).toBeLessThan(stops);
    // Reach of every wire, power of every combinator, no overlap: the rules of a compact factory on the whole module.
    const errors = createStampValidation().run(blueprint, catalog).filter(({ severity, code }) => severity === 'error'
      && ['CIRCUIT_WIRE', 'POWER_COVERAGE', 'NO_OVERLAP'].includes(code));
    expect(errors).toEqual([]);

    const byId = new Map(blueprint.entities.map((entity) => [entity.id, entity]));
    const stopsOf = blueprint.entities.filter(({ station }) => station);
    const deciders = blueprint.entities.filter(({ prototypeId }) => prototypeId === 'decider-combinator');
    expect(stopsOf.map(({ controlBehavior, trainLimit }) => [controlBehavior, trainLimit])).toEqual(stopsOf.map(() => [capStopBehavior(), undefined]));
    expect(deciders).toHaveLength(stops + 1);
    const counters = blueprint.entities.filter(({ controlBehavior }) => JSON.stringify(controlBehavior) === JSON.stringify(capCounterBehavior()));
    expect(counters).toHaveLength(stops);
    // Every combinator of the cap within the supply area of a pole.
    const poles = blueprint.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'power-pole');
    for (const decider of [...deciders, ...counters]) {
      const { width, height } = getEntityFootprint(catalog.getEntity(decider.prototypeId), decider.dir);
      expect(poles.some((pole) => {
        const radius = catalog.getEntity(pole.prototypeId).powerSupplyRadius ?? 0;
        const [px, py] = [pole.tx + 0.5, pole.ty + 0.5];
        return decider.tx < px + radius && decider.tx + width > px - radius && decider.ty < py + radius && decider.ty + height > py - radius;
      })).toBe(true);
    }

    // Networks: one red one for the block; at each stop a green one of the stop, the input of its arithmetic combinator and
    // the output of its decider, and a green wire from the arithmetic combinator to the decider.
    const wires = blueprint.wires ?? [];
    const parent = new Map<string, string>();
    const find = (key: string): string => { while (parent.get(key) && parent.get(key) !== key) key = parent.get(key)!; return key; };
    const join = (a: string, b: string) => { const [x, y] = [find(a), find(b)]; if (x !== y) parent.set(x, y); };
    const node = (id: number, connector: number) => {
      const key = `${id}:${connector}`;
      if (!parent.has(key)) parent.set(key, key);
      return key;
    };
    for (const [a, ca, b, cb] of wires) join(node(a, ca), node(b, cb));
    const block = find(node(stopsOf[0]!.id, RED_CIRCUIT_CONNECTOR));
    for (const stop of stopsOf) expect(find(node(stop.id, RED_CIRCUIT_CONNECTOR))).toBe(block);
    for (const decider of deciders) expect(find(node(decider.id, COMBINATOR_INPUT_RED))).toBe(block);
    const clocks = deciders.filter(({ controlBehavior }) => JSON.stringify(controlBehavior) === JSON.stringify(capClockBehavior(cap)));
    expect(clocks).toHaveLength(1);
    expect(find(node(clocks[0]!.id, COMBINATOR_OUTPUT_RED))).toBe(block);
    // In the order a train passes them, the stops take turns 0, 1, …; each one's decider writes its limit to it alone.
    const ordered = [...stations].sort((a, b) => a.place - b.place).map(({ station }) => stopsOf.find((stop) => stop.station === station)!);
    const membersOf = (net: string) => [...parent.keys()].filter((key) => find(key) === net).sort();
    for (const [turn, stop] of ordered.entries()) {
      const green = membersOf(find(node(stop.id, GREEN_CIRCUIT_CONNECTOR)));
      expect(green).toHaveLength(3);
      const decider = deciders.find(({ id }) => green.includes(`${id}:${COMBINATOR_OUTPUT_GREEN}`))!;
      const counter = counters.find(({ id }) => green.includes(`${id}:${COMBINATOR_INPUT_GREEN}`))!;
      expect([decider.controlBehavior, Boolean(counter)]).toEqual([capDeciderBehavior(cap, turn), true]);
      expect(membersOf(find(node(counter.id, COMBINATOR_OUTPUT_GREEN)))).toEqual([`${counter.id}:${COMBINATOR_OUTPUT_GREEN}`, `${decider.id}:${COMBINATOR_INPUT_GREEN}`].sort());
    }
    // The red network carries nothing but the block: no chest, arm or factory entity on it.
    const members = new Set([...parent.keys()].filter((key) => find(key) === block).map((key) => byId.get(Number(key.split(':')[0]))!.prototypeId));
    expect([...members].sort()).toEqual(['decider-combinator', 'medium-electric-pole', 'train-stop', ...(members.has('big-electric-pole') ? ['big-electric-pole'] : [])].sort());

    // The same request gives the same bytes.
    expect(codec.encode((await buildStationModule(catalog, request)).blueprint, catalog)).toBe(codec.encode(blueprint, catalog));
  });

  it('gives every stop of a siding with room for all its trains a manual limit of one, without a circuit', { timeout: 60_000 }, async () => {
    for (const drive of ['right', 'left'] as const) {
      const module = await buildStationModule(catalog, ask('iron-gear-wheel', 2, refs('iron-plate'), drive));
      expect(module.layout.cap).toMatchObject({ stops: 2, circuit: false });
      expect(module.blueprint.entities.filter(({ station }) => station).map(({ trainLimit, controlBehavior }) => [trainLimit, controlBehavior])).toEqual([[1, undefined], [1, undefined]]);
      expect(module.blueprint.entities.some(({ prototypeId }) => prototypeId === 'decider-combinator')).toBe(false);
    }
  });
});

describe('siding or stop yard', () => {
  const failure = async (request: StationModuleRequest) => {
    try {
      await buildStationModule(catalog, request);
    } catch (error) {
      if (error instanceof StationModuleError) return error;
      throw error;
    }
    throw new Error('expected a module error');
  };

  it('keeps the siding where its admission rules accept the plan', { timeout: 60_000 }, async () => {
    const module = await buildStationModule(catalog, ask('electronic-circuit', 10, refs('iron-plate', 'copper-plate'), 'right'));
    expect(module.layout).toMatchObject({ layout: 'siding', reason: 'siding-admitted' });
    expect(module.warnings.filter(({ code }) => code.startsWith('MODULE_LAYOUT_'))).toEqual([expect.objectContaining({
      code: 'MODULE_LAYOUT_SIDING', severity: 'warning', message: expect.stringContaining('the stops share a limit of 2 trains') as string
    })]);
  });

  it('takes the yard where the siding refuses three stops', { timeout: 60_000 }, async () => {
    const plastic = ask('plastic-bar', 22.3, refs('petroleum-gas', 'coal'), 'right', 100, red);
    const module = await buildStationModule(catalog, plastic);
    expect(module.layout).toMatchObject({ layout: 'yard', reason: 'siding-refused', sidingRefusal: { code: 'MODULE_SIDING_LOAD', maxRatePerSecond: 22.289 } });
    expect(module.blueprint.entities.filter(({ station }) => station).map(({ trainLimit }) => trainLimit)).toEqual([1, 1, 1]);
    // Just below the limit of the siding: the siding.
    expect((await buildStationModule(catalog, { ...plastic, intent: { ...plastic.intent, targets: [{ itemId: 'plastic-bar', ratePerSecond: 22.289 }] } })).layout.layout).toBe('siding');
  });

  it('refuses four stops that the siding refuses, with the largest rate of the siding', { timeout: 60_000 }, async () => {
    const error = await failure(ask('advanced-circuit', 7, refs('electronic-circuit', 'copper-cable', 'plastic-bar'), 'right', 100, red));
    expect([error.code, error.data.maxRatePerSecond, error.data.stations]).toEqual(['MODULE_SIDING_LOAD', 5.21, 4]);
    expect(error.message).toContain('the siding accepts at most 5.21/s of advanced-circuit (single siding; the stop yard refuses it too: The factory needs 4 stations');
    expect(error.message).toContain('room for 3 tracks of their own');
    // Below it the siding takes it (at 5.21/s itself the admission passes and the belts find no way, `MODULE_ROUTING`).
    expect((await buildStationModule(catalog, ask('advanced-circuit', 5, refs('electronic-circuit', 'copper-cable', 'plastic-bar'), 'right', 100, red))).layout)
      .toMatchObject({ layout: 'siding', reason: 'siding-admitted' });
  });
});
