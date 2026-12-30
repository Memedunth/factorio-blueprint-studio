import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildFluidStation, buildRailwayStation, composeRailBlueprints, createFluidStationValidation,
  createRailwayValidation, fluidStationPlan, FluidRoutingRule, FLUID_WAGON_CONNECT_SECONDS, FLUID_WAGON_VALVE_OFFSETS,
  PUMP_FULL_RATE_LEVEL, renderGridToAscii, rotateRailBlueprint, STORAGE_TANK_VOLUME
} from '@fbs/engine';
import type { FluidStationRequest, WiredBlueprint } from '@fbs/engine';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'));
const truth = fixture('fluid-wagon');
const stopped = fixture('signals').stoppedTrain;
const request: FluidStationRequest = { station: 'Oil', mode: 'load', fluidId: 'crude-oil' };
const errors = (bp: WiredBlueprint, of: FluidStationRequest = request) => createFluidStationValidation(of).run(bp, catalog);

describe('facts about pumps at a fluid wagon', () => {
  it('match Factorio 2.1.25', () => {
    const wagon = catalog.getRailway('fluid-wagon')!.rollingStock!;
    expect(wagon.fluidCapacity).toBe(truth.prototype.wagonCapacity);
    expect(catalog.getEntity('pump').fluidCapacity).toBe(truth.prototype.pumpingSpeed * 60);
    expect(STORAGE_TANK_VOLUME).toBe(truth.prototype.tankCapacity);
    expect(FLUID_WAGON_CONNECT_SECONDS * 60).toBe(1 / truth.prototype.connectorSpeed);
    for (const { level, perTick } of truth.sourceLevels) {
      expect(perTick).toBeCloseTo(truth.prototype.pumpingSpeed * Math.min(1, level / PUMP_FULL_RATE_LEVEL), 3);
    }
  });

  it('a pump reaches the wagon only against the rail, and three of them fill every valve', () => {
    for (const { gap, along } of truth.reach) {
      if (gap > 0) expect(along).toEqual([]);
      else expect(along).toEqual(expect.arrayContaining([-2.5, -1.5, -0.5, 0.5, 1.5, 2.5]));
    }
    // One pump on either of the two tiles next to each valve, and nothing else, in every rotation and both modes.
    const [a, b, c] = FLUID_WAGON_VALVE_OFFSETS.map((offset) => [offset - 0.5, offset + 0.5]);
    const triples = a!.flatMap((x) => b!.flatMap((y) => c!.map((z) => [x, y, z])));
    expect(truth.allThreePump).toHaveLength(8);
    for (const { along } of truth.allThreePump) expect(along).toEqual(triples);
    // More pumps, also on both sides, are not faster than three.
    const { pumpingSeconds, pumpsPerWagon } = fluidStationPlan(catalog);
    for (const { pumps, pumpingTicks } of truth.rates) {
      expect(pumpingTicks).toBe(Math.ceil(pumpingSeconds * 60 * pumpsPerWagon / Math.min(pumps, pumpsPerWagon)));
    }
  });
});

describe('station for fluid wagons', () => {
  it.each(['load', 'unload'] as const)('puts the %s pumps at the valves of the stopped wagon', (mode) => {
    const bp = buildFluidStation(catalog, { ...request, mode });
    const arrow = mode === 'load' ? 'v' : '^';
    expect(renderGridToAscii(bp, catalog)).toEqual([
      '....o...........',
      '..TTTTTT........',
      '..TTTTTT........',
      '..TTTTTT........',
      '..TTTTTT........',
      '..TTTTTT........',
      '..TTTTTT........',
      '...oooo.........',
      '...vv.v.........'.replaceAll('v', arrow),
      '.P.vv.v.P.....P.'.replaceAll('v', arrow),
      '================',
      '================',
      '.!............TT',
      '..............TT'
    ].join('\n'));
    const stop = bp.entities.find((entity) => entity.station)!;
    const wagonX = stop.tx + 1 + stopped.cargoWagon.x - stopped.stop.x;
    const along = bp.entities.filter(({ prototypeId }) => prototypeId === 'pump').map(({ tx }) => tx + 0.5 - wagonX);
    expect(truth.allThreePump[0].along).toContainEqual(along);
  });

  it('shows two wagons joined by one pipe', () => {
    expect(renderGridToAscii(buildFluidStation(catalog, { ...request, wagonCount: 2 }), catalog)).toMatchInlineSnapshot(`
      "............o...........
      ...TTTTTT.TTTTTT........
      ...TTTTTT.TTTTTT........
      ...TTTTTT.TTTTTT........
      ...TTTTTToTTTTTT........
      ...TTTTTT.TTTTTT........
      ...TTTTTT.TTTTTT........
      ....oooo...oooo.........
      ....vv.v...vv.v.........
      ..P.vv.v.P.vv.v.P.....P.
      ========================
      ========================
      .!....................TT
      ......................TT"
    `);
  });

  for (const wagonCount of [1, 2, 4]) {
    for (const mode of ['load', 'unload'] as const) {
      it.each([0, 1, 2, 3] as const)(`is valid for ${wagonCount} wagons, ${mode}, turned %i times`, (turns) => {
        const options = { ...request, mode, wagonCount };
        const validation = createFluidStationValidation(options, { requireConnected: true });
        const bp = rotateRailBlueprint(buildFluidStation(catalog, options), catalog, turns);
        expect(validation.run(bp, catalog)).toEqual([]);
        const encoded = codec.encode(bp, catalog);
        expect(codec.encode(rotateRailBlueprint(buildFluidStation(catalog, options), catalog, turns), catalog)).toBe(encoded);
        const imported = codec.fromDto(codec.decode(encoded), catalog);
        expect(imported.entities).toEqual(bp.entities);
        expect(imported.rails).toEqual(bp.rails);
        expect(imported.snapToGrid).toEqual({ width: bp.width, height: bp.height, absolute: true });
        expect(validation.run(imported, catalog)).toEqual([]);
        expect(codec.decode(codec.encode(imported, catalog))).toEqual(codec.decode(encoded));
      });
    }
  }

  it('states the port rate and the volume of one visit', () => {
    for (const wagonCount of [1, 2, 4]) {
      const plan = fluidStationPlan(catalog, wagonCount);
      expect(plan).toMatchObject({ volumePerVisit: 50_000 * wagonCount, bufferVolume: 100_000 * wagonCount, ratePerSecond: 3_600 * wagonCount });
      expect(plan.standSeconds).toBeCloseTo(50_000 / 3_600 + 64 / 60, 9);
      const { ports, inputs, outputs } = buildFluidStation(catalog, { ...request, mode: 'unload', wagonCount });
      expect(ports).toEqual([expect.objectContaining({ kind: 'fluid', resourceId: 'crude-oil', direction: 'out', side: 'N', ty: 0,
        ratePerSecond: plan.ratePerSecond, capacity: plan.ratePerSecond })]);
      expect(inputs).toEqual([]);
      expect(outputs).toMatchObject([{ isFluid: true, itemId: 'crude-oil', offsetTile: ports![0]!.tx, ratePerSec: plan.ratePerSecond }]);
    }
  });

  it('stands on one line with a cargo station', () => {
    const cargo = buildRailwayStation(catalog, { station: 'Plates', mode: 'load', itemId: 'iron-plate' });
    const fluid = buildFluidStation(catalog, request);
    const line = composeRailBlueprints([
      { blueprint: fluid, dx: 0, dy: 0 }, { blueprint: cargo, dx: fluid.width, dy: fluid.height - cargo.height }
    ], catalog);
    expect(line.height).toBe(fluid.height);
    const issues = createRailwayValidation(undefined, { requireConnected: true }).run(line, catalog);
    // The modules do not share a wire here; a frame around them joins the networks.
    expect(issues.filter(({ code }) => code !== 'POWER_NETWORK_DISCONNECTED')).toEqual([]);
  });

  it('rejects invalid requests before construction', () => {
    for (const invalid of [{ station: ' ' }, { fluidId: '' }, { fluidId: 'iron-plate' }, { fluidId: 'no-such-fluid' },
      { wagonCount: 0 }, { wagonCount: 1.5 }, { wagonCount: 46 }, { wagonCount: Infinity }]) {
      expect(() => buildFluidStation(catalog, { ...request, ...invalid })).toThrow();
    }
    for (const fluidId of ['water', 'steam', 'petroleum-gas']) {
      expect(() => buildFluidStation(catalog, { ...request, fluidId })).not.toThrow();
    }
    expect(errors(buildFluidStation(catalog, { ...request, wagonCount: 45 }), { ...request, wagonCount: 45 })).toEqual([]);
  });
});

describe('rules for fluid stations', () => {
  const station = () => buildFluidStation(catalog, { ...request, wagonCount: 2 });
  const two = { ...request, wagonCount: 2 };
  const codes = (bp: WiredBlueprint, of = two) => new Set(errors(bp, of).map(({ code }) => code));

  it('reports a missing, idle or turned pump', () => {
    const bp = station();
    const pump = bp.entities.find(({ prototypeId }) => prototypeId === 'pump')!;
    expect(codes({ ...bp, entities: bp.entities.filter((entity) => entity !== pump) })).toContain('RAILWAY_FLUID_STATION');
    const changed = (change: Partial<typeof pump>) =>
      ({ ...bp, entities: bp.entities.map((entity) => (entity === pump ? { ...entity, ...change } : entity)) });
    expect(codes(changed({ dir: 'N' }))).toContain('RAILWAY_FLUID_STATION');
    expect(codes(changed({ tx: pump.tx + 2 }))).toContain('RAILWAY_FLUID_STATION');
    expect(codes(bp, { ...two, mode: 'unload' })).toContain('RAILWAY_FLUID_STATION');
    expect(codes(bp, { ...two, wagonCount: 3 })).toContain('RAILWAY_FLUID_STATION');
  });

  it('reports a split network and an opening into the neighbouring module', () => {
    const bp = station();
    const link = bp.entities.find(({ prototypeId, ty }) => prototypeId === 'pipe' && ty === 4)!;
    expect(errors({ ...bp, entities: bp.entities.filter((entity) => entity !== link) }, two).map(({ message }) => message))
      .toEqual(expect.arrayContaining([expect.stringContaining("not in the station's pipe network")]));
    const id = Math.max(...bp.rails!.map((rail) => rail.id)) + 1;
    expect(errors({ ...bp, entities: [...bp.entities, { id, prototypeId: 'pipe', tx: 5, ty: 0, dir: 'N' }] }, two)
      .map(({ message }) => message)).toContain('Expected a single opening in the top edge, found 2');
  });

  it('reports a second fluid and a port above the pump rate', () => {
    const bp = station();
    const [port] = bp.ports!;
    expect(codes({ ...bp, inputs: [...bp.inputs, { ...bp.inputs[0]!, id: 'other', itemId: 'water' }] })).toContain('FLUID_FLOW_MIX');
    expect(codes({ ...bp, ports: [{ ...port!, resourceId: 'water' }] })).toContain('RAILWAY_FLUID_STATION');
    expect(codes({ ...bp, ports: [{ ...port!, ratePerSecond: port!.ratePerSecond + 1 }] })).toContain('RAILWAY_FLUID_STATION');
  });

  it('accepts a loose pump end only against the track', () => {
    const bp = station();
    const rule = new FluidRoutingRule();
    expect(rule.validate(bp, catalog)).toEqual([]);
    const loose = rule.validate({ ...bp, rails: [] }, catalog);
    expect(loose.map(({ code }) => code)).toEqual(Array.from({ length: 6 }, () => 'FLUID_PORT_UNCONNECTED'));
  });
});
