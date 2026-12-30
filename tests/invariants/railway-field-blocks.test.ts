import { beforeAll, describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildCityBlockNetwork, cutFieldBlocks, fieldFrame, planAndBuildDense, wiresBetweenBlocks,
  type CityBlockNetwork, type FieldBlock, type FieldFrame, type WiredBlueprint
} from '@fbs/engine';
import { planRequest } from '../../apps/web/src/kinds/rail/engine';
import { findRailPreset } from '../../apps/web/src/kinds/rail/presets';
import { controlRailRequest, targetsRailRequest } from '../../apps/web/src/kinds/rail/request';
import { CONTROL_REQUEST, siteNetworkRequest } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const modulo = (value: number, by: number) => ((value % by) + by) % by;

/** The site field for the default request: dense, with two workshops in a block. */
async function denseNetwork(): Promise<CityBlockNetwork> {
  const standard = targetsRailRequest();
  const { physics, stackSizes } = siteNetworkRequest(controlRailRequest().workshops, standard.beltTier);
  const { network, dense } = await planAndBuildDense(catalog, planRequest(standard, standard.targets!, findRailPreset(standard.preset)!, physics, stackSizes));
  expect(dense).toBe(true);
  return network!;
}

describe.each([
  ['dense field of the default request', true, denseNetwork],
  ['old field of the control book', false, () => buildCityBlockNetwork(catalog, CONTROL_REQUEST)]
] as const)('blocks of a field: %s', (_, isDense, build) => {
  let network: CityBlockNetwork;
  let field: WiredBlueprint;
  let frame: FieldFrame;
  let blocks: FieldBlock[];
  beforeAll(async () => {
    network = await build();
    const page = codec.decodeBook(network.bookString).blueprint_book.blueprints[0]!;
    field = codec.fromDto({ blueprint: page.blueprint }, catalog, 'field');
    frame = fieldFrame(network, isDense)!;
    blocks = cutFieldBlocks(field, frame, catalog);
  }, 120_000);

  it('puts every entity and rail of the field into exactly one block', () => {
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks.reduce((sum, { blueprint }) => sum + blueprint.entities.length, 0)).toBe(field.entities.length);
    expect(blocks.reduce((sum, { blueprint }) => sum + blueprint.rails!.length, 0)).toBe(field.rails!.length);
    const stations = blocks.flatMap((block) => block.stations);
    expect([...stations].sort()).toEqual(field.entities.flatMap(({ station }) => station ?? []).sort());
  });

  it('gives the field again when every block snaps to its place on the grid', () => {
    const key = (id: string, x: number, y: number, turn: number) => `${id}:${x},${y}:${turn}`;
    const wanted = [
      ...field.entities.map(({ prototypeId, tx, ty, dir }) => key(prototypeId, tx, ty, dir)),
      ...field.rails!.map(({ prototypeId, tx, ty, direction }) => key(prototypeId, tx, ty, direction))
    ];
    const left = new Set(wanted);
    for (const block of blocks) {
      const { tx: dx, ty: dy, blueprint } = block;
      const placed = [
        ...blueprint.entities.map(({ prototypeId, tx, ty, dir }) => key(prototypeId, tx + dx, ty + dy, dir)),
        ...blueprint.rails!.map(({ prototypeId, tx, ty, direction }) => key(prototypeId, tx + dx, ty + dy, direction))
      ];
      for (const item of placed) expect(left.delete(item), item).toBe(true);
      // The absolute grid is one for all blocks: the junction coincides with the middle of the intersection.
      const { width, height, positionRelativeToGrid: at } = blueprint.snapToGrid!;
      expect([modulo(dx - at!.tx - frame.middle.tx, width), modulo(dy - at!.ty - frame.middle.ty, height)]).toEqual([0, 0]);
    }
    expect(left.size).toBe(0);
  });

  it('keeps the rails on their even grid and every circuit inside its block', () => {
    for (const { blueprint: { snapToGrid, width, height, entities, rails } } of blocks) {
      const { tx, ty } = snapToGrid!.positionRelativeToGrid!;
      for (const value of [tx, ty, width, height, snapToGrid!.width, snapToGrid!.height]) expect(modulo(value, 2)).toBe(0);
      expect([...entities, ...rails!].every((item) => item.tx >= 0 && item.ty >= 0)).toBe(true);
    }
    const between = wiresBetweenBlocks(field, blocks);
    expect(between.circuit).toBe(0);
    // The road power line crosses block boundaries: in the game the poles connect it themselves.
    expect(between.copper).toBeGreaterThan(0);
  });

  it('survives the codec', () => {
    for (const { blueprint } of blocks) {
      const back = codec.fromDto(codec.decode(codec.encode(blueprint, catalog)), catalog, blueprint.id);
      expect(back.entities.map(({ prototypeId, tx, ty, dir, station }) => [prototypeId, tx, ty, dir, station]))
        .toEqual(blueprint.entities.map(({ prototypeId, tx, ty, dir, station }) => [prototypeId, tx, ty, dir, station]));
      expect(back.snapToGrid).toEqual(blueprint.snapToGrid);
    }
  });
});
