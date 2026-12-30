import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import type { PlacedEntity, ProductionIntent } from '@fbs/ir';
import { BlueprintCodec, buildStationModule, createStampValidation, renderGridToAscii, stationSupplyModel, suppliedView, type StationModule } from '@fbs/engine';
import { buildBeltNetwork, inserterEndpoints } from '../../packages/engine/src/grid/beltNetwork.js';
import { isInserter } from '../../packages/engine/src/grid/inserterGeometry.js';
import { turnedModule } from '../../packages/engine/src/railway/blockField.js';
import { openFactory } from '../../packages/engine/src/railway/openFactory.js';
import { TIDY_LIMITS } from '../support/denseField';

/** Workshops of a dense field laid out as players build them (`StationModuleRequest.tidy`). */
const catalog = new VanillaCatalog();
const stackSizes = Object.fromEntries(vanillaDataset.items.map(({ id, stackSize }) => [id, stackSize]));
const intentOf = (itemId: string, ratePerSecond: number, ...supplied: string[]): ProductionIntent => ({
  targets: [{ itemId, ratePerSecond }],
  options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book', suppliedItems: supplied.map((id) => ({ itemId: id })) }
});
const CASES = {
  smelter: intentOf('iron-plate', 13.3),
  circuits: intentOf('electronic-circuit', 3, 'iron-plate', 'copper-plate'),
  engines: intentOf('engine-unit', 1, 'iron-plate', 'steel-plate'),
  sulfur: intentOf('sulfur', 0.5)
};
const built = new Map<string, Promise<StationModule>>();
const moduleOf = (name: keyof typeof CASES, tidy: boolean) => {
  const key = `${name} ${tidy}`;
  if (!built.has(key)) built.set(key, buildStationModule(catalog, { intent: CASES[name], cell: { drive: 'right', pitch: 118, height: 68 }, stackSizes, ...(tidy && { tidy }) }));
  return built.get(key)!;
};
/** Belt pieces, the undergrounds and bends among them, and the lowest row with a building below the stops. */
function shapeOf({ blueprint }: StationModule) {
  const kind = (entity: PlacedEntity) => catalog.getEntity(entity.prototypeId).category;
  const belts = blueprint.entities.filter((entity) => /belt|splitter/.test(kind(entity)));
  const byId = new Map(blueprint.entities.map((entity) => [entity.id, entity]));
  const into = new Map<number, PlacedEntity[]>();
  for (const [from, to] of buildBeltNetwork(blueprint, catalog).next) if (to) into.set(to.id, [...into.get(to.id) ?? [], byId.get(from)!]);
  const bends = belts.filter((entity) => kind(entity) === 'belt' && into.get(entity.id)?.length === 1 && into.get(entity.id)![0]!.dir !== entity.dir).length;
  const stations = blueprint.composition.blocks.filter(({ id }) => /^station-/.test(id));
  const isStation = (id: number) => stations.some(({ firstEntityId, entityCount }) => id >= firstEntityId && id < firstEntityId + entityCount);
  return { belts: belts.length, undergrounds: belts.filter((entity) => entity.undergroundType).length, bends, bottom: Math.max(...blueprint.entities.filter(({ id }) => !isStation(id)).map(({ ty }) => ty)) };
}

describe('tidy workshops', () => {
  for (const name of Object.keys(CASES) as Array<keyof typeof CASES>) {
    it(`${name}: valid, the same every time, and straighter and lower than the plain one`, async () => {
      const [tidy, plain] = [await moduleOf(name, true), await moduleOf(name, false)];
      const { view } = suppliedView(catalog, CASES[name]);
      const ascii = renderGridToAscii(tidy.blueprint, catalog);
      expect(createStampValidation().run(stationSupplyModel(tidy.blueprint, view), view).filter(({ severity }) => severity === 'error'), ascii).toEqual([]);
      const codec = new BlueprintCodec();
      const dto = codec.decode(codec.encode(tidy.blueprint, catalog));
      expect(codec.decode(codec.encode(codec.fromDto(dto, catalog), catalog))).toEqual(dto);
      const again = await buildStationModule(catalog, { intent: CASES[name], cell: { drive: 'right', pitch: 118, height: 68 }, stackSizes, tidy: true });
      expect(JSON.stringify(again.blueprint)).toBe(JSON.stringify(tidy.blueprint));

      const [shape, before] = [shapeOf(tidy), shapeOf(plain)];
      if (process.env.LOOK) console.log(name, shape, before);
      for (const what of ['undergrounds', 'bends', 'bottom'] as const) expect(shape[what], `${what}\n${ascii}`).toBeLessThanOrEqual(TIDY_LIMITS[name][what]);
      expect(shape.undergrounds).toBeLessThan(before.undergrounds);
      expect(shape.bottom).toBeLessThan(before.bottom);
      // A belt that goes around instead of under another one may cost a bend, but far fewer than the undergrounds it saves.
      expect(2 * (shape.undergrounds + shape.bends)).toBeLessThanOrEqual(2 * (before.undergrounds + before.bends) - before.undergrounds / 2);
      // The same stops with the same flows: a plan made with the plain module holds for the tidy one.
      const flows = ({ stations }: StationModule) => stations.map(({ station, mode, ratePerSecond, stopSeconds, trainsPerHour }) => ({ station, mode, ratePerSecond, stopSeconds, trainsPerHour }))
        .sort((a, b) => (a.station < b.station ? -1 : 1));
      expect(flows(tidy)).toEqual(flows(plain));
      expect(tidy.layout).toMatchObject({ layout: plain.layout.layout, reason: plain.layout.reason });
    }, 60_000);
  }

  it('one belt of ore and one of coal feed both rows of a smelter', async () => {
    const { blueprint: { composition } } = await moduleOf('smelter', true);
    const rows = composition.blocks.find(({ id }) => id === 'iron-plate')!;
    expect(rows.ports.filter(({ direction }) => direction === 'in').map(({ resourceId }) => resourceId).sort()).toEqual(['coal', 'iron-ore']);
    const plain = await moduleOf('smelter', false);
    expect(plain.blueprint.composition.blocks.find(({ id }) => id === 'iron-plate')!.ports.filter(({ direction }) => direction === 'in')).toHaveLength(4);
  }, 60_000);

  it('compares every placement of a workshop with three parts: the first ones by the estimate had a knot of belts', async () => {
    const module = await buildStationModule(catalog, {
      intent: intentOf('logistic-science-pack', 1, 'electronic-circuit', 'iron-plate'), cell: { drive: 'right', pitch: 102, height: 68 }, stackSizes, layout: 'siding', stand: 'near', tidy: true
    });
    const shape = shapeOf(module);
    if (process.env.LOOK) console.log('logistics', shape);
    for (const what of ['undergrounds', 'bends', 'bottom'] as const) expect(shape[what], `${what}\n${renderGridToAscii(module.blueprint, catalog)}`).toBeLessThanOrEqual(TIDY_LIMITS.logistics[what]);
  }, 60_000);

  it('leaves the siding of a second workshop free and leans to its half of the block', async () => {
    const centres: Partial<Record<'near' | 'left' | 'right', number>> = {};
    for (const stand of ['near', 'left', 'right'] as const) {
      const module = await buildStationModule(catalog, { intent: CASES.circuits, cell: { drive: 'right', pitch: 118, height: 68 }, stackSizes, layout: 'siding', stand, tidy: true });
      const { view } = suppliedView(catalog, CASES.circuits);
      const ascii = renderGridToAscii(module.blueprint, catalog);
      expect(createStampValidation().run(stationSupplyModel(module.blueprint, view), view).filter(({ severity }) => severity === 'error'), ascii).toEqual([]);
      // Ten tiles along the right and the lower side belong to the other workshop.
      expect(module.blueprint.entities.filter(({ tx, ty }) => tx >= 118 - 10 || ty >= 68 - 10), ascii).toEqual([]);
      const machines = module.blueprint.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'assembler');
      centres[stand] = machines.reduce((sum, { tx }) => sum + tx + 1.5, 0) / machines.length;
    }
    expect(centres.left!).toBeLessThan(59);
    expect(centres.right!).toBeGreaterThan(59);
  }, 60_000);

  it.each(['circuits', 'sulfur'] as const)('%s: works the same turned by 180 degrees, as the second workshop of a block', async (name) => {
    const module = await moduleOf(name, true);
    const turned = turnedModule(catalog, module);
    // Every belt leads to the same one and every arm takes from and gives to the same as before the turn.
    const ways = ({ blueprint }: StationModule) => {
      const { next, tiles } = buildBeltNetwork(blueprint, catalog);
      const arms = blueprint.entities.filter(({ prototypeId }) => isInserter(catalog.getEntity(prototypeId)));
      return { belts: [...next].map(([from, to]) => [from, to?.id]), arms: arms.map((arm) => [arm.id, ...inserterEndpoints(arm, tiles).map((end) => end?.id)]) };
    };
    expect(ways(turned)).toEqual(ways(module));
    expect(ways(module).arms.length).toBeGreaterThan(0);
    expect(turnedModule(catalog, turned).blueprint.entities).toEqual(module.blueprint.entities);
  }, 60_000);

  it('opens no factory without its plan', async () => {
    expect(openFactory(catalog, (await moduleOf('smelter', false)).blueprint, undefined, 'yellow')).toBeUndefined();
  }, 60_000);
});
