import type { CardinalDir, PlacedEntity } from '@fbs/ir';
import { BlueprintCodec, renderGridToAscii } from '@fbs/engine';
import { describe, expect, it } from 'vitest';
import { SpaceAgeCatalog } from '../../packages/data/src/spaceAgeCatalog';
import { directionStep, getActiveFluidPorts, getRotatedFluidBox, oppositeDirection } from '../../packages/engine/src/grid/fluidGeometry';
import { inserterReach, isInserter } from '../../packages/engine/src/grid/inserterGeometry';
import { getEntityFootprint } from '../../packages/engine/src/grid/tileGrid';
import type { ModulePort, ShipModule } from '../../packages/engine/src/ships/heavy/contract';
import { foundryChain } from '../../packages/engine/src/ships/heavy/foundryChain';
import { nuclearStrip } from '../../packages/engine/src/ships/heavy/nuclearStrip';
import { railCell } from '../../packages/engine/src/ships/heavy/railCell';
import { rocketCell } from '../../packages/engine/src/ships/heavy/rocketCell';
import { ShipCanvas } from '../../packages/engine/src/ships/shipCanvas';
import { shipParts } from '../../packages/engine/src/ships/shipParts';

const catalog = new SpaceAgeCatalog();
const parts = shipParts(catalog);
const codec = new BlueprintCodec();

const small = { magazinesPerSecond: 0.7, platesPerSecond: 0.8, steelPerSecond: 0 };
const large = { magazinesPerSecond: 1.6, platesPerSecond: 0.8, steelPerSecond: 1 };
/** Each module as is and mirrored. */
const builders: ReadonlyArray<[string, (mirrored: boolean) => ShipModule]> = [
  ['foundry chain, one caster', (mirrored) => foundryChain(catalog, { ...small, mirrored })],
  ['foundry chain, one caster and steel', (mirrored) => foundryChain(catalog, { ...small, steelPerSecond: 1, mirrored })],
  ['foundry chain, two casters', (mirrored) => foundryChain(catalog, { ...large, steelPerSecond: 0, mirrored })],
  ['foundry chain, two casters and steel', (mirrored) => foundryChain(catalog, { ...large, mirrored, stockLimit: 500 })],
  ['foundry chain, plates only', (mirrored) => foundryChain(catalog, { magazinesPerSecond: 0, platesPerSecond: 3, steelPerSecond: 0, mirrored })],
  ['rocket cell', (mirrored) => rocketCell(catalog, { mirrored, stockLimit: 500 })],
  ['explosives cell', (mirrored) => rocketCell(catalog, { mirrored, explosivesOnly: true })],
  ['rail cell', (mirrored) => railCell(catalog, { mirrored, assemblers: 4 })],
  ['half nuclear strip', (mirrored) => nuclearStrip(catalog, { mirrored, size: 'half' })],
  ['full nuclear strip', (mirrored) => nuclearStrip(catalog, { mirrored, size: 'full' })]
];
const cases = builders.flatMap(([name, build]) => [false, true].map((mirrored) => [`${name}${mirrored ? ', mirrored' : ''}`, () => build(mirrored)] as const));

function lay(module: ShipModule, tx = 0, ty = 0) {
  const canvas = new ShipCanvas(catalog, parts);
  module.lay(canvas, tx, ty);
  const entities = canvas.grid.getEntities();
  const byTile = new Map<string, PlacedEntity>();
  for (const entity of entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) byTile.set(`${entity.tx + dx},${entity.ty + dy}`, entity);
  }
  return { canvas, entities, byTile };
}
const spatialOf = (module: ShipModule, { canvas, entities }: ReturnType<typeof lay>) => ({
  id: 'module', label: 'module', width: module.width, height: module.height, entities: [...entities], wires: canvas.wires, inputs: [], outputs: []
});
const ascii = (module: ShipModule) => renderGridToAscii(spatialOf(module, lay(module)), catalog);
const step = (dx: number, dy: number, dir: CardinalDir, length = 1): string => `${dx + directionStep[dir][0] * length},${dy + directionStep[dir][1] * length}`;
const flow = (ports: readonly ModulePort[], item: string) => ports.filter((port) => port.item === item || port.fluid === item).reduce((sum, { perSecond }) => sum + perSecond, 0);
/** Openings of the entity something flows through: per recipe, or all of them if it has none. */
const openings = (entity: PlacedEntity) => {
  const prototype = catalog.getEntity(entity.prototypeId);
  if (entity.recipeId) return getActiveFluidPorts(prototype, catalog.getRecipe(entity.recipeId), entity.dir);
  return (prototype.fluidBoxes ?? []).map((box) => getRotatedFluidBox(prototype, box, entity.dir));
};

describe('heavy ship modules', () => {
  it.each(cases)('%s: fits its rectangle and survives the codec', (_, build) => {
    const module = build();
    const laid = lay(module);
    const inside = [...laid.byTile.keys()].map((tile) => tile.split(',').map(Number) as [number, number]);
    expect(Math.min(...inside.map(([x]) => x))).toBeGreaterThanOrEqual(0);
    expect(Math.min(...inside.map(([, y]) => y))).toBeGreaterThanOrEqual(0);
    expect(Math.max(...inside.map(([x]) => x))).toBeLessThan(module.width);
    expect(Math.max(...inside.map(([, y]) => y))).toBeLessThan(module.height);
    const spatial = spatialOf(module, laid);
    expect(codec.toDto(codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog), catalog)).toEqual(codec.toDto(spatial, catalog));
    // The place on the canvas changes nothing.
    expect(lay(module, 5, -9).entities.map(({ tx, ty }) => [tx - 5, ty + 9])).toEqual(laid.entities.map(({ tx, ty }) => [tx, ty]));
  });

  it.each(cases)('%s: every port has its belt, arm or fluid opening', (_, build) => {
    const module = build();
    const { byTile, entities } = lay(module);
    for (const [ports, input] of [[module.inlets, true], [module.outlets, false]] as const) {
      for (const { kind, dx, dy, side, item } of ports) {
        const own = byTile.get(`${dx},${dy}`);
        const label = `${kind} ${item ?? 'fluid'} at ${dx},${dy}`;
        if (kind === 'belt') {
          expect(own?.prototypeId, label).toBe(parts.belt.id);
          expect(byTile.has(step(dx, dy, side)), label).toBe(false);
          if (!input) expect(own!.dir, label).toBe(side);
        } else if (kind === 'fluid') {
          expect(own, label).toBeDefined();
          if (own!.prototypeId !== parts.pipe.id) expect(openings(own!).some((box) => own!.tx + box.dx === dx && own!.ty + box.dy === dy && box.side === side), label).toBe(true);
          expect(byTile.has(step(dx, dy, side)), label).toBe(false);
        } else {
          expect(own, label).toBeUndefined();
          const arm = byTile.get(step(dx, dy, oppositeDirection[side]));
          expect(arm && isInserter(catalog.getEntity(arm.prototypeId)), label).toBe(true);
          expect(arm!.dir, label).toBe(input ? side : oppositeDirection[side]);
          if (arm!.inserterFilterItemId) expect(arm!.inserterFilterItemId, label).toBe(item);
        }
      }
    }
    // Every inserter has a source and a destination: a module entity or a port.
    const reachable = new Set([...byTile.keys(), ...[...module.inlets, ...module.outlets].filter(({ kind }) => kind === 'arm').map(({ dx, dy }) => `${dx},${dy}`)]);
    for (const arm of entities.filter(({ prototypeId }) => isInserter(catalog.getEntity(prototypeId)))) {
      for (const dir of [arm.dir, oppositeDirection[arm.dir]]) expect(reachable.has(step(arm.tx, arm.ty, dir, inserterReach(arm.prototypeId))), `${arm.prototypeId} at ${arm.tx},${arm.ty}`).toBe(true);
    }
  });

  it.each(cases)('%s: fluids reach every machine', (_, build) => {
    const module = build();
    const { byTile, entities } = lay(module);
    const outside = new Set(module.inlets.filter(({ kind }) => kind === 'fluid').map(({ dx, dy, side }) => step(dx, dy, side)));
    for (const entity of entities.filter(({ recipeId }) => recipeId)) {
      for (const port of openings(entity)) {
        const next = step(entity.tx + port.dx, entity.ty + port.dy, port.side);
        const other = byTile.get(next);
        const met = outside.has(next) || other?.prototypeId === parts.pipe.id || (other !== undefined && openings(other)
          .some((box) => `${other.tx + box.dx},${other.ty + box.dy}` === next && box.side === oppositeDirection[port.side]));
        expect(met, `${entity.recipeId} opening at ${next}`).toBe(true);
      }
    }
  });

  it('returns crushed chunks to the crusher and holds the river arm meanwhile', () => {
    for (const module of [foundryChain(catalog, small), foundryChain(catalog, { ...large, mirrored: true }), rocketCell(catalog, {}), rocketCell(catalog, { mirrored: true })]) {
      const { canvas, entities } = lay(module);
      const gated = entities.filter(({ prototypeId, controlBehavior }) => isInserter(catalog.getEntity(prototypeId)) && controlBehavior?.circuit_enabled);
      const loop = entities.filter(({ prototypeId, controlBehavior }) => prototypeId === parts.belt.id && controlBehavior?.circuit_read_hand_contents);
      expect([gated.length, loop.length, canvas.wires.length]).toEqual([1, 2, 2]);
      expect(gated[0]!.controlBehavior!.circuit_condition).toEqual({ first_signal: { name: gated[0]!.inserterFilterItemId }, constant: 1, comparator: '<' });
      expect(new Set(canvas.wires.flatMap(([from, , to]) => [from, to]))).toEqual(new Set([...gated, ...loop].map(({ id }) => id)));
      // There is nowhere to throw anything out inside the ship.
      expect(module.voids).toEqual([]);
    }
  });

  it('stops the output arms by the hub stock', () => {
    const limited = (module: ShipModule) => lay(module).entities.flatMap(({ controlBehavior }) => controlBehavior?.logistic_condition ? [controlBehavior.logistic_condition] : []);
    expect(limited(foundryChain(catalog, { ...large, stockLimit: 700 }))).toEqual(Array(2).fill({ first_signal: { name: 'firearm-magazine' }, constant: 700, comparator: '<' }));
    expect(limited(rocketCell(catalog, { stockLimit: 300 }))).toEqual(Array(2).fill({ first_signal: { name: 'rocket' }, constant: 300, comparator: '<' }));
    expect(limited(railCell(catalog, { assemblers: 3, stockLimit: 40 }))).toHaveLength(3);
    expect(limited(rocketCell(catalog, {}))).toEqual([]);
  });

  it('gives the rates measured in the game', () => {
    const one = foundryChain(catalog, small);
    expect(flow(one.outlets, 'firearm-magazine')).toBeCloseTo(0.7375, 6);
    expect(flow(one.outlets, 'iron-plate')).toBe(0.8);
    const two = foundryChain(catalog, large);
    expect(flow(two.outlets, 'firearm-magazine')).toBeCloseTo(1.675, 6);
    expect(flow(two.outlets, 'steel-plate')).toBeCloseTo(1.875, 6);
    const rockets = rocketCell(catalog, {});
    expect(flow(rockets.outlets, 'rocket')).toBeCloseTo(0.4, 6);
    expect(flow(rockets.inlets, 'iron-plate')).toBeCloseTo(0.8, 6);
    expect(flow(rockets.inlets, 'water')).toBeCloseTo(4, 6);
    // One explosives cell feeds exactly four rocket machines.
    const rails = railCell(catalog, { assemblers: 4 });
    expect(flow(rails.outlets, 'railgun-ammo')).toBeCloseTo(0.2, 6);
    expect(flow(rails.inlets, 'explosives')).toBeCloseTo(flow(rocketCell(catalog, { explosivesOnly: true }).outlets, 'explosives'), 6);
    expect(flow(rails.inlets, 'steel-plate')).toBeLessThan(flow(two.outlets, 'steel-plate'));
    // Consumption from the stand, kW; the calculated value is at most 1 % below it and at most 5 % above.
    for (const [module, measured] of [[one, 3765], [two, 11_273], [rockets, 1371], [rails, 1590]] as const) {
      expect(module.averagePowerKW / measured).toBeGreaterThan(0.99);
      expect(module.averagePowerKW / measured).toBeLessThan(1.05);
    }
  });

  it('gives the reactor a new cell only when it cools down', () => {
    for (const mirrored of [false, true]) {
      const { canvas, entities } = lay(nuclearStrip(catalog, { mirrored, size: 'half' }));
      const core = entities.find(({ controlBehavior }) => controlBehavior?.read_temperature)!;
      const feed = entities.find(({ inserterFilterItemId }) => inserterFilterItemId === 'uranium-fuel-cell')!;
      const { first_signal: signal, constant, comparator } = feed.controlBehavior!.circuit_condition!;
      expect([signal, comparator]).toEqual([core.controlBehavior!.temperature_signal, '<']);
      // Exchangers work from 500 °C, and above 1000 °C the heat is lost.
      expect(constant).toBeGreaterThan(500);
      expect(constant).toBeLessThan(1000);
      expect(canvas.wires.map(([from, , to]) => [from, to])).toEqual([[core.id, feed.id]]);
    }
  });

  it('takes chunks and flux of a ring from the west', () => {
    const chain = foundryChain(catalog, { ...large, steelPerSecond: 0, onRing: true });
    expect(chain.width).toBe(18);
    const fromRing = chain.inlets.filter(({ item }) => item === 'calcite' || item === 'metallic-asteroid-chunk');
    expect(fromRing.length).toBeGreaterThanOrEqual(2);
    expect(new Set(fromRing.map(({ kind }) => kind))).toEqual(new Set(['arm']));
    expect(flow(chain.outlets, 'firearm-magazine')).toBeCloseTo(1.675, 6);
    expect(() => foundryChain(catalog, { ...large, onRing: true })).toThrow();
  });

  it('refuses more than one chain can cast', () => {
    expect(() => foundryChain(catalog, { magazinesPerSecond: 2, platesPerSecond: 0, steelPerSecond: 0 })).toThrow('more than one chain');
    expect(() => foundryChain(catalog, { ...small, steelPerSecond: 2 })).toThrow('more than one chain');
    expect(() => railCell(catalog, { assemblers: 0 })).toThrow();
  });

  it('powers the Aquilo set from half a strip and the edge set from a full one', () => {
    const half = nuclearStrip(catalog, { size: 'half' });
    const full = nuclearStrip(catalog, { size: 'full' });
    expect([half.width, half.height, half.producedKW, half.cellsPerHour]).toEqual([7, 17, 20_000, 18]);
    expect([full.width, full.height, full.producedKW, full.cellsPerHour]).toEqual([7, 29, 40_000, 18]);
    expect(flow(half.inlets, 'water')).toBeCloseTo(20.62, 2);
    const load = (modules: readonly ShipModule[]) => modules.reduce((sum, { averagePowerKW }) => sum + averagePowerKW, 0);
    expect(load([half, foundryChain(catalog, small), rocketCell(catalog, {})])).toBeLessThan(half.producedKW);
    expect(load([full, foundryChain(catalog, large), foundryChain(catalog, small), rocketCell(catalog, {}), rocketCell(catalog, { explosivesOnly: true }), railCell(catalog, { assemblers: 4 })]))
      .toBeLessThan(full.producedKW);
  });

  it('draws as designed', () => {
    expect(ascii(foundryChain(catalog, small))).toMatchInlineSnapshot(`
      ".i..MMMMM.
      AAA.MMMMM.
      AAAIMMMMM.
      AAA.MMMMM.
      ....MMMMMI
      .MMIMMMMM.
      iMM.MMMMM.
      .MM.MMMMM.
      .ii.MMMMM.
      .>>.MMMMMi"
    `);
    expect(ascii(foundryChain(catalog, large))).toMatchInlineSnapshot(`
      ".i..MMMMMMMMMM..i.
      AAA.MMMMMMMMMM.AAA
      AAAIMMMMMMMMMMIAAA
      AAA.MMMMMMMMMM.AAA
      .>>.MMMMMMMMMMI>>>
      .ii..oooooooo.....
      .MMIMMMMMMMMMM....
      iMMIMMMMMMMMMM....
      .MM.MMMMMMMMMM....
      ....MMMMMMMMMM....
      ..^iMMMMMMMMMMI>>>"
    `);
    expect(ascii(rocketCell(catalog, {}))).toMatchInlineSnapshot(`
      "........AAAi
      ....CCC.AAAi
      ....CCCiAAA.
      .MMiCCCiAAAi
      iMM..iooAAAi
      .MMiCCCoAAA.
      .ii.CCCo....
      .>>.CCCo...."
    `);
    expect(ascii(railCell(catalog, { assemblers: 4 }))).toMatchInlineSnapshot(`
      "AAAAAAAAAAAA
      AAAAAAAAAAAA
      AAAAAAAAAAAA
      iLLiLLiLLiLL
      >>>>>>>>>>>>
      >>>>>>>>>>>>"
    `);
    expect(ascii(nuclearStrip(catalog, { size: 'half' }))).toMatchInlineSnapshot(`
      "GGG.GGG
      GGG.GGG
      GGG.GGG
      GGG.GGG
      GGG.GGG
      GGG.GGG
      GGG.GGG
      GGG.GGG
      GGG.GGG
      GGG.GGG
      HHH.HHH
      HHHoHHH
      .NNNNN.
      .NNNNN.
      iNNNNN.
      .NNNNN.
      iNNNNN."
    `);
  });
});
