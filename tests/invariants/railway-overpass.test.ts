import { beforeAll, describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import {
  BRIDGE_TILES, BlueprintCodec, overpassHalf, RailSignallingRule, buildCityBlockCell, catalogWithImports, createRailwayValidation, getRailBlockedTiles, planAndBuildDense, stationPorts, renderGridToAscii, trainLengthTiles,
  type DenseBuild, type DenseBuildRequest
} from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { PHYSICS, STACK_SIZES } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';
import { findRailPreset } from '../../apps/web/src/kinds/rail/presets';
import { schedulesOf } from '../support/denseField';

/**
 * City blocks with overpasses of Space Age: the through track of the horizontal road goes over every junction. In the
 * game (2.1.28, `cityBlockFieldStand.ts --crossing overpass`) this field delivered 0.9998 of 1/s.
 */
const timeout = 120_000;
const preset = findRailPreset('rhd-100-1-1')!;
let catalog: IGameDataCatalog;
let built: DenseBuild;

const request = (itemId: string, more: Partial<DenseBuildRequest> = {}): DenseBuildRequest => ({
  targets: [{ itemId, ratePerSecond: 1 }],
  options: { gameVersion: preset.options.gameVersion, beltTier: 'yellow', furnaceTier: preset.options.furnaceTier, assemblerTier: preset.options.assemblerTier, outputMode: 'blueprint-book' },
  cell: { ...preset.cell, crossing: 'overpass' }, physics: PHYSICS, stackSizes: STACK_SIZES, policy: preset.policy, ...more
});

beforeAll(async () => {
  const full = await loadSpaceAgeCatalog();
  catalog = catalogWithImports(full, full.getSurface('nauvis')!);
  built = await planAndBuildDense(catalog, request('logistic-science-pack'));
}, timeout);

describe('a block with an overpass', () => {
  const cellOf = (pitch: number, height: number) => buildCityBlockCell(catalog, { drive: 'right', pitch, height, crossing: 'overpass', trainTiles: trainLengthTiles({ front: 1, wagons: 1, rear: 0 }, catalog) });

  it('has two bridges between ramps, short enough to stand without a support', () => {
    const { blueprint } = cellOf(142, 76);
    const ascii = renderGridToAscii(blueprint, catalog);
    const ramps = blueprint.rails!.filter(({ prototypeId }) => prototypeId === 'rail-ramp');
    const bridge = blueprint.rails!.filter(({ prototypeId }) => prototypeId === 'elevated-straight-rail');
    expect(ramps, ascii).toHaveLength(4);
    expect(ramps.every(({ direction }) => direction === 4 || direction === 12)).toBe(true);
    const rows = Map.groupBy(bridge, ({ ty }) => ty);
    expect(rows.size).toBe(2);
    for (const rails of rows.values()) expect(2 * rails.length).toBeLessThanOrEqual(BRIDGE_TILES);
  });

  it('keeps every pole off the ramps and in reach of the next one', () => {
    const { blueprint: { rails, entities }, poles, neighbourWires, options: { pitch, height } } = cellOf(142, 76);
    const taken = new Set(rails!.filter(({ prototypeId }) => prototypeId === 'rail-ramp').flatMap((rail) => getRailBlockedTiles(rail, catalog)).map(({ tx, ty }) => `${tx},${ty}`));
    for (const { tx, ty } of entities) for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) expect(taken.has(`${tx + x},${ty + y}`)).toBe(false);
    const reach = catalog.getEntity(poles[0]!.prototypeId).wireReach!;
    for (const { side, fromId, toId } of neighbourWires) {
      const [from, to] = [poles.find(({ id }) => id === fromId)!, poles.find(({ id }) => id === toId)!];
      const [dx, dy] = side === 'E' ? [to.tx + pitch - from.tx, to.ty - from.ty] : [to.tx - from.tx, to.ty - height - from.ty];
      expect(Math.hypot(dx, dy), side).toBeLessThanOrEqual(reach);
    }
  });

  it('refuses a block narrower than its ramps', () => {
    expect(() => cellOf(2 * overpassHalf(4).across, 100)).toThrow(/leaves no room/);
  });
});

describe('a field with overpasses', () => {
  it('is dense, passes every check, and its trains are proven to go on for ever', () => {
    expect(built.dense).toBe(true);
    expect(built.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const { blueprint, ports, modules, balance } = built.network!;
    expect(createRailwayValidation().run(blueprint, catalog)).toEqual([]);
    let proven: boolean | undefined;
    const issues = new RailSignallingRule({
      ports, trainTiles: modules[0]!.module.cell.options.trainTiles, maxTrains: balance.trains,
      stationTrains: { stations: stationPorts(catalog, blueprint), trains: schedulesOf(built.network!), onProof: (proof) => { proven = proof.proven; } }
    }).validate(blueprint, catalog);
    expect({ issues, proven }).toEqual({ issues: [], proven: true });
  });

  it('comes back from the book as it was', () => {
    const codec = new BlueprintCodec();
    const pages = codec.decodeBook(built.network!.bookString).blueprint_book.blueprints;
    expect(pages[0]!.blueprint.entities!.filter(({ name }) => name === 'rail-ramp').length).toBeGreaterThan(0);
    for (const { blueprint: page } of pages) expect(codec.decode(codec.encode(codec.fromDto({ blueprint: page }, catalog), catalog))).toEqual({ blueprint: page });
  });

  it('is no larger than measured: 33 672 tiles, and its workshops stand two to a block', () => {
    const { blueprint: { width, height, entities }, modules } = built.network!;
    // The same request on the ground: 24 992 tiles and 1227 entities. The ramps take the rest.
    expect(width * height).toBeLessThanOrEqual(33_672);
    expect(entities.length).toBeLessThanOrEqual(1225);
    expect(modules.filter(({ turned }) => turned)).toHaveLength(2);
  });

  it('is the same book every time', async () => {
    const again = await planAndBuildDense(catalog, request('logistic-science-pack'));
    expect(again.network!.bookString).toBe(built.network!.bookString);
  }, timeout);
});

describe('blocks in the size of the player', () => {
  it('stand in exactly that size, on the ground and with overpasses', async () => {
    for (const [cell, pitch, height] of [[preset.cell, 100, 100], [{ ...preset.cell, crossing: 'overpass' }, 150, 100]] as const) {
      const { network, dense } = await planAndBuildDense(catalog, request('logistic-science-pack', { cell, sizes: [{ pitch, height }] }));
      expect(dense).toBe(true);
      expect(network!.modules[0]!.module.cell.options).toMatchObject({ pitch, height });
      expect(createRailwayValidation().run(network!.blueprint, catalog)).toEqual([]);
    }
  }, timeout);

  it('are refused rather than changed where the workshops do not fit', async () => {
    const { network, issues } = await planAndBuildDense(catalog, request('logistic-science-pack', { cell: preset.cell, sizes: [{ pitch: 90, height: 56 }] }));
    expect(network).toBeUndefined();
    expect(issues.some(({ severity }) => severity === 'error')).toBe(true);
  }, timeout);
});
