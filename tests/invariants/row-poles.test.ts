import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, createStampValidation, renderGridToAscii, rowLibrary
} from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { asCompactBlueprint } from '../../packages/engine/src/assemblers/compactBlueprint';
import { getEntityFootprint } from '../../packages/engine/src/grid/tileGrid';
import { emitBlueprint, placePoles, PoleError, slotTiles, verticals, wirePoles } from '../../packages/engine/src/rows/emit';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { rebuild } from '../../packages/engine/src/rows/replay';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';
import { composeFactory, readFactory } from '../../tools/row-composer/src/factory';
import { problemFor, readPlacement, scenarioById, splitId } from '../../tools/row-composer/src/problem';

const catalog = new VanillaCatalog();
const pipeline = createStampValidation();
const codec = new BlueprintCodec();

function outwardBeltEnds(blueprint: WiredBlueprint, gameCatalog: IGameDataCatalog): string[] {
  const ports = new Set((blueprint.ports ?? []).map((port) => `${port.tx},${port.ty}`));
  const hits: string[] = [];
  for (const entity of blueprint.entities) {
    if (ports.has(`${entity.tx},${entity.ty}`)) continue;
    const proto = gameCatalog.getEntity(entity.prototypeId);
    const isBeltLike = proto.category === 'belt' || entity.undergroundType === 'output';
    if (!isBeltLike) continue;
    const leaves = (entity.dir === 'W' && entity.tx === 0)
      || (entity.dir === 'E' && entity.tx === blueprint.width - 1)
      || (entity.dir === 'N' && entity.ty === 0)
      || (entity.dir === 'S' && entity.ty === blueprint.height - 1);
    if (leaves) hits.push(`${entity.prototypeId}@(${entity.tx},${entity.ty})${entity.dir}`);
  }
  return hits;
}

function wireComponentCount(poles: ReadonlyArray<{ x: number; y: number }>): number {
  if (!poles.length) return 0;
  const edges = wirePoles(poles, catalog, rowLibrary.prototypes.pole);
  const adj = poles.map(() => [] as number[]);
  for (const [a, b] of edges) {
    adj[a]!.push(b);
    adj[b]!.push(a);
  }
  const seen = new Set([0]);
  for (const curr of seen) for (const next of adj[curr]!) seen.add(next);
  return seen.size === poles.length ? 1 : 2;
}

type Tile = { x: number; y: number };

/** Connecting pole networks as it was before the speed-up: a queue, a full scan of free tiles of neighbouring rows, an extra wave. */
function referenceJoin(tiles: ReadonlyMap<number, unknown>, width: number, height: number, reach: number, existing: readonly Tile[]): Tile[] {
  const poles = [...existing];
  const near = (a: Tile, b: Tile) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 <= reach ** 2;
  const free: Tile[] = [];
  const rows = Array.from({ length: height }, (): number[] => []);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (tiles.has(y * width + x)) continue;
      rows[y]!.push(free.length);
      free.push({ x, y });
    }
  }
  const maxStep = Math.floor(reach);
  const around = (tile: Tile) => rows.slice(Math.max(0, tile.y - maxStep), tile.y + maxStep + 1).flat().filter((index) => near(free[index]!, tile));
  for (;;) {
    const part = new Set([0]);
    for (const index of part) poles.forEach((pole, other) => { if (near(poles[index]!, pole)) part.add(other); });
    if (part.size === poles.length) return poles;
    const others = poles.filter((_, index) => !part.has(index));
    const queue = [...new Set([...part].flatMap((pole) => around(poles[pole]!)))].sort((a, b) => a - b);
    const from = new Map(queue.map((index) => [index, -1]));
    let found = -1;
    for (const index of queue) {
      if (others.some((pole) => near(pole, free[index]!))) {
        found = index;
        break;
      }
      for (const next of around(free[index]!)) {
        if (from.has(next)) continue;
        from.set(next, index);
        queue.push(next);
      }
    }
    if (found < 0) throw new PoleError('Power poles cannot be joined', 1);
    for (let index = found; index >= 0; index = from.get(index)!) poles.push(free[index]!);
  }
}

const occupiedTiles = (entities: readonly PlacedEntity[], width: number): Map<number, PlacedEntity> => new Map(entities.flatMap((entity) => {
  const size = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
  return Array.from({ length: size.width * size.height }, (_, at): [number, PlacedEntity] =>
    [(entity.ty + Math.floor(at / size.width)) * width + entity.tx + (at % size.width), entity]);
}));

const PRE_P3_BUDGETS: ReadonlyArray<{ id: string; kind: 'whole' | 'factory'; maxArea: number; preEntities: number }> = [
  { id: 'automation-pack-red-compact', kind: 'whole', maxArea: 9 * 19, preEntities: 62 },
  { id: 'military-pack-red-compact', kind: 'whole', maxArea: 15 * 31, preEntities: 166 },
  { id: 'chemical-pack-red-compact', kind: 'whole', maxArea: 29 * 44, preEntities: 454 },
  { id: 'production-pack-red-compact', kind: 'factory', maxArea: 46 * 89, preEntities: 1158 },
  { id: 'pu2-red-compact-d1', kind: 'factory', maxArea: 30 * 117, preEntities: 1434 }
];

const WORKSHOPS = [
  'ac0.5-yellow-compact',
  'automation-pack-red-compact',
  'ec2.5-yellow-compact',
  'iron15-red-compact',
  'iron15-yellow-compact',
  'logistic-pack-red-compact',
  'military-pack-red-compact',
  'plastic6-yellow-compact',
  'chemical-pack-red-compact',
  'production-pack-red-compact--advanced-circuit',
  'production-pack-red-compact--production-science-pack',
  'production-pack-red-compact--steel-plate',
  'pu2-red-compact-d1--electronic-circuit',
  'pu2-red-compact-d1--processing-unit',
  'chemical-pack-red-compact--advanced-circuit',
  'chemical-pack-red-compact--chemical-science-pack',
  'chemical-pack-red-compact--engine-unit',
  'chemical-pack-red-compact--plastic-bar'
] as const;

describe('Connecting pole networks in waves gives the same poles as the full search', () => {
  const pole = rowLibrary.prototypes.pole;
  const reach = catalog.getEntity(pole).wireReach!;
  const outcome = (run: () => Tile[]) => {
    try {
      return run();
    } catch (error) {
      expect(error).toBeInstanceOf(PoleError);
      return (error as Error).message;
    }
  };

  it('lab and PU stacks: the same order of connecting poles', () => {
    const units = new Map(workshopUnits(rowLibrary).filter((unit) => !unit.linkInputs.length).map((unit) => [unit.id, unit]));
    for (const [id, copies] of [['research1-red-compact', 1], ['research1-red-compact', 2], ['pu2-red-compact-d1', 4]] as const) {
      const unit = units.get(id)!;
      const { blueprint } = assembleWorkshops(Array.from({ length: copies }, () => unit), scenarioById(unit.source.entry.id).intent, catalog, rowLibrary.prototypes, false);
      const { blocks } = asCompactBlueprint(blueprint)!.composition;
      const own = new Set(blueprint.entities.filter((entity) => entity.prototypeId === pole
        && blocks.some(({ firstEntityId, entityCount }) => entity.id >= firstEntityId && entity.id < firstEntityId + entityCount)));
      const kept = blueprint.entities.filter((entity) => entity.prototypeId !== pole || own.has(entity));
      const existing = [...own].map(({ tx, ty }) => ({ x: tx, y: ty }));
      const tiles = occupiedTiles(kept, blueprint.width);
      const joined = placePoles(kept, tiles, blueprint.width, blueprint.height, catalog, pole, existing);
      const added = joined.slice(existing.length);
      expect(joined, `${id} x${copies}`).toEqual(referenceJoin(tiles, blueprint.width, blueprint.height, reach, existing));
      expect(added.length, `${id} x${copies}`).toBeGreaterThan(0);
      const withPoles = { ...blueprint, entities: [...kept, ...added.map(({ x, y }, index): PlacedEntity => ({ id: blueprint.entities.length + index + 1, prototypeId: pole, tx: x, ty: y, dir: 'N' }))] };
      expect(withPoles.entities.length).toBe(blueprint.entities.length);
      if (id === 'research1-red-compact' && copies === 1) console.log(`${id}, poles added ${added.length}:\n${renderGridToAscii(withPoles, catalog)}`);
    }
  }, 60_000);

  it('small grids with obstacles: the same chain or the same error', () => {
    let seed = 20261218;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    let failed = 0;
    let added = 0;
    for (let run = 0; run < 120; run++) {
      const [width, height] = [12 + Math.floor(next() * 50), 8 + Math.floor(next() * 30)];
      const density = 0.3 + next() * 0.69;
      const taken = Array.from({ length: width * height }, (_, index) => index).filter(() => next() < density);
      const existing = Array.from({ length: 2 + Math.floor(next() * 4) }, () => ({ x: Math.floor(next() * width), y: Math.floor(next() * height) }));
      const tiles = new Map<number, PlacedEntity>([...taken, ...existing.map(({ x, y }) => y * width + x)]
        .map((index) => [index, { id: index, prototypeId: pole, tx: index % width, ty: Math.floor(index / width), dir: 'N' }]));
      const expected = outcome(() => referenceJoin(tiles, width, height, reach, existing));
      expect(outcome(() => placePoles([], tiles, width, height, catalog, pole, existing)), `grid ${run}`).toEqual(expected);
      if (typeof expected === 'string') failed++;
      else added += expected.length - existing.length;
    }
    expect(failed).toBeGreaterThan(0);
    expect(added).toBeGreaterThan(0);
  });

  it('a solid wall wider than the wire reach leaves the error "Power poles cannot be joined"', () => {
    const [width, height] = [40, 5];
    const tiles = new Map<number, PlacedEntity>();
    for (let y = 0; y < height; y++) for (let x = 5; x < 35; x++) tiles.set(y * width + x, { id: 1, prototypeId: pole, tx: x, ty: y, dir: 'N' });
    expect(() => placePoles([], tiles, width, height, catalog, pole, [{ x: 0, y: 0 }, { x: 39, y: 4 }])).toThrow('Power poles cannot be joined');
  });
});

describe('power pole slots in the row step and belts without outward ends', () => {
  it('all 12 individual workshops place poles only in row slots, have no outward belt ends and pass round-trip', async () => {
    const asciiChecked = new Set(['automation-pack-red-compact', 'military-pack-red-compact', 'production-pack-red-compact--steel-plate']);
    for (const id of WORKSHOPS) {
      const stored = readPlacement(id)!;
      const { scenario, workshop } = splitId(id);
      const problem = await problemFor(scenario, catalog, stored.share, stored.orePorts, workshop);
      const { placement, routing } = rebuild(stored, problem, catalog);
      const blueprint = emitBlueprint(problem, placement, routing, catalog, id);
      const { rowY, height } = verticals(routing);
      const slots = new Set(slotTiles(problem, routing, rowY, height).map(({ x, y }) => `${x},${y}`));
      const poles = blueprint.entities.filter(({ prototypeId }) => prototypeId === rowLibrary.prototypes.pole);
      const offSlot = poles.filter(({ tx, ty }) => !slots.has(`${tx},${ty}`));

      expect(offSlot, `${id} off-slot poles`).toEqual([]);
      expect(outwardBeltEnds(blueprint, catalog), `${id} outward belts`).toEqual([]);
      expect(pipeline.run(blueprint, catalog).filter(({ severity }) => severity === 'error'), id).toEqual([]);

      const exported = exportable(blueprint, catalog);
      const decoded = codec.fromDto(codec.decode(codec.encode(exported, catalog)), catalog);
      expect(decoded.entities.length, `${id} codec round-trip`).toBe(exported.entities.length);

      if (asciiChecked.has(id)) {
        const ascii = renderGridToAscii(blueprint, catalog);
        console.log(`P3 workshop ${id}:\n${ascii}`);
        expect(ascii.length).toBeGreaterThan(0);
      }
    }
  });

  it('5 recorded factories within area and the allowance (≤ +15 entities), 0 off-slot poles in workshops and 0 outward belt ends', async () => {
    for (const { id, kind, maxArea, preEntities } of PRE_P3_BUDGETS) {
      const { scenario } = splitId(id);
      let blueprint: WiredBlueprint;
      if (kind === 'whole') {
        const stored = readPlacement(id)!;
        const problem = await problemFor(scenario, catalog, stored.share, stored.orePorts);
        const { placement, routing } = rebuild(stored, problem, catalog);
        blueprint = emitBlueprint(problem, placement, routing, catalog, id);
        const { rowY, height } = verticals(routing);
        const slots = new Set(slotTiles(problem, routing, rowY, height).map(({ x, y }) => `${x},${y}`));
        const offSlot = blueprint.entities
          .filter(({ prototypeId }) => prototypeId === rowLibrary.prototypes.pole)
          .filter(({ tx, ty }) => !slots.has(`${tx},${ty}`));
        expect(offSlot, id).toEqual([]);
      } else {
        const factory = readFactory(id)!;
        const composed = await composeFactory(scenario, catalog, factory.order, factory.mouth);
        blueprint = composed.blueprint;
        const compact = asCompactBlueprint(blueprint)!;
        const poleProto = catalog.getEntity(rowLibrary.prototypes.pole);
        const radius = poleProto.powerSupplyRadius!;
        const workshopPoles: Array<{ x: number; y: number }> = [];
        for (const instance of composed.instances) {
          const block = compact.composition.blocks.find((b) => b.id === `${instance.workshop}#${instance.copy}`)!;
          const { rowY, height } = verticals(instance.routing);
          const localSlots = new Set(slotTiles(instance.problem, instance.routing, rowY, height).map(({ x, y }) => `${block.tx + x},${block.ty + y}`));
          const ownPoles = blueprint.entities.filter(({ id: eid, prototypeId }) =>
            prototypeId === rowLibrary.prototypes.pole && eid >= block.firstEntityId && eid < block.firstEntityId + block.entityCount);
          expect(ownPoles.filter(({ tx, ty }) => !localSlots.has(`${tx},${ty}`)), `${id} ${block.id}`).toEqual([]);
          for (const pole of ownPoles) workshopPoles.push({ x: pole.tx, y: pole.ty });
        }
        // Every pole added by the composer is only a connecting one, not hidden coverage of unpowered machines.
        const consumers = blueprint.entities.filter(({ prototypeId }) => (catalog.getEntity(prototypeId).electricPowerKW ?? 0) > 0)
          .map((e) => ({ tx: e.tx, ty: e.ty, ...getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir) }));
        for (const c of consumers) {
          const covered = workshopPoles.some(({ x, y }) => c.tx < x + 0.5 + radius && c.tx + c.width > x + 0.5 - radius && c.ty < y + 0.5 + radius && c.ty + c.height > y + 0.5 - radius);
          expect(covered, `${id} consumer at (${c.tx},${c.ty}) uncovered by slot poles`).toBe(true);
        }
        const allPoles = blueprint.entities.filter(({ prototypeId }) => prototypeId === rowLibrary.prototypes.pole).map(({ tx, ty }) => ({ x: tx, y: ty }));
        expect(wireComponentCount(allPoles), `${id} unified copper network`).toBe(1);
        if (allPoles.length > workshopPoles.length) expect(wireComponentCount(workshopPoles), `${id} extra poles only bridge`).toBeGreaterThan(1);
      }
      expect(blueprint.width * blueprint.height, `${id} area`).toBeLessThanOrEqual(maxArea);
      expect(blueprint.entities.length, `${id} entities (+15 cap)`).toBeLessThanOrEqual(preEntities + 15);
      expect(outwardBeltEnds(blueprint, catalog), `${id} outward belts`).toEqual([]);
      expect(pipeline.run(blueprint, catalog).filter(({ severity }) => severity === 'error'), id).toEqual([]);
    }
  });

  it('the chemical-2lvl demo and multi-copy stacks add extra poles only to connect the network and have no belt ends', async () => {
    const chemFactory = readFactory('chemical-pack-red-compact')!;
    const chemDemo = (await composeFactory(splitId('chemical-pack-red-compact').scenario, catalog, chemFactory.order, chemFactory.mouth)).blueprint;
    expect(chemDemo.width * chemDemo.height).toBeLessThanOrEqual(28 * 71);
    expect(outwardBeltEnds(chemDemo, catalog)).toEqual([]);
    expect(pipeline.run(chemDemo, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);

    const units = workshopUnits(rowLibrary).filter((u) => !u.linkInputs.length);
    const byId = new Map(units.map((u) => [u.id, u]));
    const stacks: Array<[string, number, boolean]> = [
      ['automation-pack-red-compact', 3, true],
      ['iron15-red-compact', 2, true],
      ['iron15-yellow-compact', 2, true],
      ['ec2.5-yellow-compact', 6, true],
      ['plastic6-yellow-compact', 5, true],
      ['ac0.5-yellow-compact', 4, true],
      ['logistic-pack-red-compact', 3, true],
      ['military-pack-red-compact', 3, true],
      ['chemical-pack-red-compact', 3, true],
      ['production-pack-red-compact', 2, false],
      ['pu2-red-compact-d1', 2, false],
      ['production-pack-red-compact--steel-plate', 2, true],
      ['pu2-red-compact-d1--electronic-circuit', 2, true],
      ['production-pack-red-compact--advanced-circuit', 3, true]
    ];
    for (const [id, copies, packed] of stacks) {
      const unit = byId.get(id)!;
      const intent = scenarioById(unit.source.entry.id).intent ?? { layoutMode: 'compact-factory', targets: [{ itemId: unit.product, ratePerSecond: copies * unit.rate }], options: OPTION_SETS.red };
      const built = assembleWorkshops(Array.from({ length: copies }, () => unit), intent, catalog, rowLibrary.prototypes, packed);
      const { blueprint } = built;
      const compact = asCompactBlueprint(blueprint)!;
      const workshopPoles: Array<{ x: number; y: number }> = [];
      for (const instance of built.composed!.instances) {
        const block = compact.composition.blocks.find((b) => b.id === `${instance.workshop}#${instance.copy}`)!;
        const { rowY, height } = verticals(instance.routing);
        const localSlots = new Set(slotTiles(instance.problem, instance.routing, rowY, height).map(({ x, y }) => `${block.tx + x},${block.ty + y}`));
        const ownPoles = blueprint.entities.filter(({ id: eid, prototypeId }) =>
          prototypeId === rowLibrary.prototypes.pole && eid >= block.firstEntityId && eid < block.firstEntityId + block.entityCount);
        expect(ownPoles.filter(({ tx, ty }) => !localSlots.has(`${tx},${ty}`)), `${id} x${copies} ${block.id}`).toEqual([]);
        for (const pole of ownPoles) workshopPoles.push({ x: pole.tx, y: pole.ty });
      }
      const allPoles = blueprint.entities.filter(({ prototypeId }) => prototypeId === rowLibrary.prototypes.pole).map(({ tx, ty }) => ({ x: tx, y: ty }));
      expect(wireComponentCount(allPoles), `${id} x${copies} unified copper network`).toBe(1);
      if (allPoles.length > workshopPoles.length) {
        // Without connecting poles the network falls apart or the workshops do not reach each other.
        expect(wireComponentCount(workshopPoles), `${id} x${copies} extra poles only bridge`).toBeGreaterThan(1);
      }
      expect(outwardBeltEnds(blueprint, catalog), `${id} x${copies} outward belts`).toEqual([]);
      expect(pipeline.run(blueprint, catalog).filter(({ severity }) => severity === 'error'), `${id} x${copies}`).toEqual([]);
    }
  });
});
