import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator, LinearProductionSolver, createRowFactoryStrategy, createStampValidation, getEntityFootprint, renderGridToAscii, rowEntries, rowShapes } from '@fbs/engine';
import type { RowFactoryStrategyOptions, WiredBlueprint } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { quickGap } from '../../packages/engine/src/rows/cellGap';
import { arrangeFactory, replayFloor } from '../../packages/engine/src/rows/columns';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { buildWorkshops, seamGap } from '../../packages/engine/src/rows/factory';
import { cropped } from '../../packages/engine/src/rows/turn';
import type { RowProblem } from '../../packages/engine/src/rows/model';
import { Canvas, drawNested, drawSpine, nestable, nestedSpine, solveSpine, styleOf } from '../../packages/engine/src/rows/spine';
import type { SpineNet } from '../../packages/engine/src/rows/spine';
import { stackedRowLibrary } from '../support/stackedRowLibrary';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();

const intentOf = (targets: Record<string, number>, belt: 'yellow' | 'red'): ProductionIntent => ({
  targets: Object.entries(targets).map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), layoutMode: 'compact-factory',
  options: {
    beltTier: belt, gameVersion: 'vanilla-2.0', outputMode: 'blueprint-book', optimizationProfile: 'compact',
    ...(belt === 'red' ? { modulePreset: 'beaconed-t3', beaconDensity: 'auto', furnaceTier: 'electric', assemblerTier: 3 }
      : { modulePreset: 'none', furnaceTier: 'steel', assemblerTier: 2 })
  }
} as ProductionIntent);

const compose = async (intent: ProductionIntent, options: RowFactoryStrategyOptions = {}): Promise<WiredBlueprint | undefined> =>
  (await createRowFactoryStrategy({ library: stackedRowLibrary, ...options }).compose({ intent, catalog, solve: (request) => new LinearProductionSolver().solve(request, catalog) }))?.spatial;

const outward = { left: ['W', 'E'], right: ['E', 'W'], top: ['N', 'S'], bottom: ['S', 'N'] } as const;

const area = ({ width, height }: WiredBlueprint) => width * height;

/** "Before -> after" of dense factories: the recorded stack -> two columns (area, exact measured limits). */
const cases = [
  { name: 'yellow science (red belts)', intent: intentOf({ 'utility-science-pack': 1 }, 'red'), stack: 6273, columns: 4544 },
  { name: 'purple science (red belts)', intent: intentOf({ 'production-science-pack': 1 }, 'red'), stack: 4094, columns: 3960 },
  // 4656 rather than 4416: in the smaller factory a port stood on a belt that already turns; with other workshop shapes the same request gives 4085.
  { name: 'blue science (yellow belts)', intent: intentOf({ 'chemical-science-pack': 1 }, 'yellow'), stack: 5162, columns: 4656 },
  { name: 'rocket parts', intent: intentOf({ 'rocket-part': 0.1 }, 'red'), stack: 4686, columns: 3888 },
  // Two dozen raw material ports face the trunk: without exits in the seams no trunk would compose.
  { name: 'research with all packs', intent: intentOf({ research: 1 }, 'red'), stack: 24412, columns: 14148 },
  { name: 'processing units on yellow belts, eight identical lanes', intent: intentOf({ 'processing-unit': 2 }, 'yellow'), stack: 20440, columns: 18920 }
];

describe('several columns of a row factory', () => {
  it.each(cases)('$name: smaller area, 0 errors, ports on the edge, round-trip', async ({ intent, stack, columns }) => {
    const recorded = (await compose(intent))!;
    const built = (await compose(intent, { arrangement: 'smallest' }))!;
    expect(area(recorded)).toBe(stack);
    expect(area(built)).toBeLessThanOrEqual(columns);
    expect(createStampValidation().run(built, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);

    // The production is the same as in the recorded stack.
    const produced = (bp: WiredBlueprint) => bp.outputs.map(({ itemId, ratePerSec }) => [itemId, Number(ratePerSec.toFixed(6))]);
    expect(produced(built)).toEqual(produced(recorded));
    const machines = (bp: WiredBlueprint) => bp.entities.filter(({ recipeId }) => recipeId).length;
    expect(machines(built)).toBe(machines(recorded));

    const edge = { left: 0, right: built.width - 1, top: 0, bottom: built.height - 1 } as const;
    const ascii = renderGridToAscii(built, catalog).split('\n');
    for (const port of [...built.inputs, ...built.outputs]) {
      const [tx, ty] = port.side === 'left' || port.side === 'right' ? [edge[port.side], port.offsetTile] : [port.offsetTile, edge[port.side]];
      const entity = built.entities.find((own) => own.tx === tx && own.ty === ty);
      expect(entity, port.id).toBeDefined();
      // A port belt faces outwards for a product and inwards for raw material.
      if (!port.isFluid) expect(entity!.dir, port.id).toBe(outward[port.side!][built.outputs.includes(port) ? 0 : 1]);
    }
    expect(ascii.length).toBeGreaterThanOrEqual(built.height);

    const exported = exportable(built, catalog);
    const decoded = codec.fromDto(codec.decode(codec.encode(exported, catalog)), catalog);
    const shape = (bp: WiredBlueprint) => bp.entities.map(({ prototypeId, tx, ty, dir, undergroundType, recipeId }) =>
      [prototypeId, tx, ty, dir, undergroundType, recipeId].join('/')).sort();
    expect(shape(decoded)).toEqual(shape(exported));
  }, 60_000);

  it('a product in the outermost row of a corridor goes outwards', () => {
    const problem = { beltTier: 'red', prototypes: { pipe: 'pipe', pipeToGround: 'pipe-to-ground' } } as unknown as RowProblem;
    const canvas = new Canvas(catalog, styleOf(problem, catalog));
    const net: SpineNet = { tag: { refs: [] }, port: { kind: 'item', direction: 'out' }, ends: [{ side: 'left', row: 0 }], exit: { end: 'N', edge: 0, lanes: 0 } };
    const spine = solveSpine([net], canvas.style.reach)!;
    expect(drawSpine(canvas, spine, 3, { W: 0, E: 3 })).toEqual([{ net: 0, side: 'N', at: 2 }]);
    expect(canvas.puts.map(({ entity: { tx, ty, dir } }) => [tx, ty, dir])).toEqual([[1, 0, 'E'], [2, 0, 'N']]);
  });

  it('half a corridor with many belts: steps without crossings, more tracks than the limit of a shared trunk', () => {
    const problem = { beltTier: 'yellow', prototypes: { pipe: 'pipe', pipeToGround: 'pipe-to-ground' } } as unknown as RowProblem;
    for (const side of ['left', 'right'] as const) {
      const canvas = new Canvas(catalog, styleOf(problem, catalog));
      // 28 networks: fourteen up and fourteen down, two adjacent ones are pipes.
      const nets: SpineNet[] = Array.from({ length: 28 }, (_, index) => ({
        tag: { refs: [] }, port: { kind: index === 4 || index === 5 ? 'fluid' : 'item', direction: index % 3 ? 'in' : 'out' },
        ends: [{ side, row: 2 + 3 * index }], exit: { end: index < 14 ? 'N' : 'S', edge: index < 14 ? 0 : 86, lanes: 0 }
      }));
      const plan = nestedSpine(nets, side);
      expect(plan.tracks).toBe(15);
      const exits = drawNested(canvas, plan, 50)!;
      expect(new Set(exits.map(({ side: end, at }) => `${end}${at}`)).size).toBe(28);
      // There are no tunnels: nothing crosses.
      expect(canvas.puts.some(({ entity }) => entity.undergroundType)).toBe(false);
    }
  });

  it('shared corridor belt: a splitter before every branch, a tunnel under other rows, no other rows next to a branch', () => {
    const problem = { beltTier: 'yellow', prototypes: { pipe: 'pipe', pipeToGround: 'pipe-to-ground' } } as unknown as RowProblem;
    const style = styleOf(problem, catalog);
    const net = (kind: 'item' | 'fluid', rows: readonly number[]): SpineNet => ({
      tag: { refs: [] }, port: { kind, direction: 'in' }, ends: rows.map((row) => ({ side: 'left', row })), exit: { end: 'N', edge: 0, lanes: 0 }
    });
    const nets = [net('item', [5, 20]), net('item', [10, 24]), net('fluid', [14, 30])];
    expect(nestable(nets, style.reach)).toBe(true);
    const canvas = new Canvas(catalog, style);
    const plan = nestedSpine(nets, 'left');
    expect(plan.tracks).toBe(6);
    expect(drawNested(canvas, plan, 0)!.map(({ side, at }) => `${side}${at}`)).toEqual(['N3', 'N5', 'N1']);
    const of = (prototypeId: string) => canvas.puts.filter(({ entity }) => entity.prototypeId === prototypeId).map(({ entity: { tx, ty, dir } }) => [tx, ty, dir]);
    expect(of(style.splitter)).toEqual([[2, 4, 'S'], [4, 9, 'S']]);
    // The first belt passes the tenth row of the second one underground.
    expect(of(style.tunnel)).toEqual([[3, 11, 'S'], [3, 9, 'S']]);
    expect(canvas.tunnelsPaired(canvas.puts.map(({ entity }) => entity))).toBe(true);
    // The row before the branch is foreign, more consecutive rows than a tunnel spans, a branch near the port.
    expect(nestable([net('item', [5, 20]), net('item', [4, 24])], style.reach)).toBe(false);
    expect(nestable([net('item', [20]), ...[8, 9, 10, 11, 12].map((row) => net('item', [row, 30 + row]))], style.reach)).toBe(false);
    expect(nestable([net('item', [1, 20])], style.reach)).toBe(false);
  });

  it('opposing underground lines in one row do not cross: the game would connect the wrong ends', () => {
    const problem = { beltTier: 'red', prototypes: { pipe: 'pipe', pipeToGround: 'pipe-to-ground' } } as unknown as RowProblem;
    const style = styleOf(problem, catalog);
    // Obstacles force both lines to dive: east 1 → 5, west 7 → 3.
    const crossing = (blockers: number[]) => {
      const canvas = new Canvas(catalog, style);
      for (const tx of blockers) canvas.put({ prototypeId: style.belt, tx, ty: 0, dir: 'S' }, 0);
      const east = canvas.line([0, 0], [5, 0], 'E', false, false);
      expect(canvas.putAll(east, 1)).toBe(true);
      return { canvas, west: canvas.line([8, 0], [3, 0], 'W', false, false) };
    };
    expect(crossing([2, 4]).west).toBeUndefined();
    const { canvas } = crossing([2, 4]);
    expect(canvas.tunnelsPaired(canvas.puts.map(({ entity }) => entity))).toBe(true);
    canvas.put({ prototypeId: style.tunnel, tx: 3, ty: 0, dir: 'W', undergroundType: 'output' }, 2);
    canvas.put({ prototypeId: style.tunnel, tx: 7, ty: 0, dir: 'W', undergroundType: 'input' }, 2);
    expect(canvas.tunnelsPaired(canvas.puts.map(({ entity }) => entity))).toBe(false);
  });

  it('a long proof that there are too few tracks does not eat up the search with a wider channel', () => {
    // Nine networks to one end: eight tracks are too few, and proving it takes longer than the node limit.
    const right = [105, 125, 126, 127, 134, 164];
    const nets: SpineNet[] = [...[150, 162].map((row) => ({ side: 'left' as const, row })), ...right.map((row) => ({ side: 'right' as const, row }))]
      .map((end) => ({ tag: { refs: [] }, port: { kind: 'item', direction: 'in' }, ends: [end], exit: { end: 'S', edge: 178, lanes: 0 } }));
    nets.push({ tag: { refs: [] }, port: { kind: 'fluid', direction: 'in' }, ends: [{ side: 'right', row: 87 }, { side: 'right', row: 155 }], exit: { end: 'S', edge: 178, lanes: 0 } });
    expect(solveSpine(nets, { belt: 6, pipe: 10 })?.tracks).toBe(9);
  });

  it('composes a mix for which the stand has no record; without the option there is still no answer', async () => {
    const intent = intentOf({ 'automation-science-pack': 1, 'logistic-science-pack': 1, 'military-science-pack': 1 }, 'red');
    const misses: string[] = [];
    expect(await compose(intent, { onMiss: (reason) => misses.push(reason) })).toBeUndefined();
    expect(misses).toEqual(['NO_STAND']);
    const built = (await compose(intent, { arrangement: 'smallest', onMiss: (reason) => misses.push(reason) }))!;
    expect(misses).toHaveLength(1);
    expect(area(built)).toBeLessThanOrEqual(1296);
    expect(renderGridToAscii(built, catalog)).toMatchSnapshot();
  }, 60_000);

  it('gives the same bytes twice and passes the orchestrator check', async () => {
    const { intent } = cases[0]!;
    const first = codec.encode(exportable((await compose(intent, { arrangement: 'smallest' }))!, catalog), catalog);
    expect(codec.encode(exportable((await compose(intent, { arrangement: 'smallest' }))!, catalog), catalog)).toBe(first);
    const engine = new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy({ library: stackedRowLibrary, arrangement: 'smallest' })], layoutStrategiesExclusive: true });
    // The orchestrator itself rejects blueprints with validator errors.
    const { artifact } = await engine.run(intent, catalog);
    expect(area(artifact.blocks[0]!.spatial)).toBeLessThanOrEqual(cases[0]!.columns);
  }, 60_000);

  // With the shapes from dense factories: 26x96/828, 39x70/1032, 26x44/407.
  /** Shapes from beacon rows and candidates: size and entities of the recorded stack and arrangement (exact measured values). */
  it.each([
    ['purple science', { 'production-science-pack': 1 }, [46, 89, 1172], [26, 96, 828]],
    ['processing units', { 'processing-unit': 2 }, [30, 117, 1437], [74, 38, 954]],
    ['yellow science', { 'utility-science-pack': 1 }, [41, 153, 1725], [39, 70, 1032]],
    ['blue science', { 'chemical-science-pack': 1 }, [29, 44, 455], [26, 44, 407]],
    ['iron', { 'iron-plate': 30 }, [24, 23, 189], [32, 13, 124]],
    ['steel', { 'steel-plate': 10 }, [42, 49, 663], [38, 34, 488]]
  ] as const)('%s: chooses between workshop shapes and extra records', async (_, targets, before, after) => {
    const intent = intentOf(targets, 'red');
    const size = (bp: WiredBlueprint) => [bp.width, bp.height, bp.entities.length];
    const recorded = (await compose(intent))!;
    expect(size(recorded)).toEqual(before);
    const built = (await compose(intent, { arrangement: { shapes: rowShapes, entries: rowEntries } }))!;
    expect(size(built)).toEqual(after);
    expect(createStampValidation().run(built, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    const made = (bp: WiredBlueprint) => bp.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    expect(made(built)).toBeCloseTo(made(recorded), 6);
  }, 60_000);

  it('keeps the limits: aspect ratio and share of extra entities', async () => {
    const intent = intentOf({ 'chemical-science-pack': 1 }, 'yellow');
    const recorded = (await compose(intent))!;
    const ratio = ({ width, height }: WiredBlueprint) => Math.max(width / height, height / width);
    const cheap = (await compose(intent, { arrangement: { maxGrowth: 0 } }))!;
    expect(cheap.entities.length).toBeLessThanOrEqual(recorded.entities.length);
    const typical = (await compose(intent, { arrangement: {} }))!;
    expect(typical.entities.length).toBeLessThanOrEqual(1.05 * recorded.entities.length);
    expect(area(typical)).toBeLessThan(area(recorded));
    const wide = (await compose(intent, { arrangement: { maxGrowth: Infinity, effort: 0.1 } }))!;
    for (const built of [cheap, typical, wide]) expect(ratio(built)).toBeLessThanOrEqual(Math.max(4, ratio(recorded)));
  }, 60_000);

  it('spare work gives a small factory a longer pass, and without it the short one stays: the same bytes', async () => {
    const intent = intentOf({ 'processing-unit': 0.5 }, 'yellow');
    const quick = { shapes: rowShapes, entries: rowEntries, effort: 0.07, maxGrowth: 0 };
    const built = async (budget?: number) => (await compose(intent, { arrangement: { ...quick, ...(budget !== undefined && { budget }) } }))!;
    const [short, empty, full, again] = [await built(), await built(0), await built(160_000), await built(160_000)];
    const text = (bp: WiredBlueprint) => codec.encode(exportable(bp, catalog), catalog);
    // A 35x146 lane becomes a 46x77 factory (with passes from the smallest cover, 47x77 and 1 777 entities); game 2.1.28: 100 % of plan.
    expect([short, full].map(({ width, height, entities }) => [width, height, entities.length])).toEqual([[35, 146, 1806], [46, 77, 1757]]);
    expect(text(empty)).toBe(text(short));
    expect(text(again)).toBe(text(full));
  }, 60_000);

  it('workshop beacons do not reach machines of the neighbouring column or lane', async () => {
    const built = (await compose(intentOf({ research: 1 }, 'red'), { arrangement: 'smallest' }))!;
    const { blocks } = built.composition!;
    const homeOf = ({ tx, ty }: { tx: number; ty: number }) => blocks.findIndex((block) =>
      tx >= block.tx && tx < block.tx + block.width && ty >= block.ty && ty < block.ty + block.height);
    const boxes = built.entities.map((entity) => {
      const prototype = catalog.getEntity(entity.prototypeId);
      return { entity, prototype, ...getEntityFootprint(prototype, entity.dir), home: homeOf(entity) };
    });
    const beacons = boxes.filter(({ prototype }) => prototype.beaconProfile);
    expect(beacons.length).toBeGreaterThan(50);
    const foreign = boxes.filter(({ entity }) => entity.recipeId).flatMap((machine) => beacons.filter((beacon) => {
      const radius = beacon.prototype.beaconProfile!.supplyRadius;
      return beacon.home !== machine.home && beacon.entity.tx - radius < machine.entity.tx + machine.width && beacon.entity.tx + beacon.width + radius > machine.entity.tx
        && beacon.entity.ty - radius < machine.entity.ty + machine.height && beacon.entity.ty + beacon.height + radius > machine.entity.ty;
    }));
    expect(foreign).toEqual([]);
  }, 60_000);

  it('a recorded arrangement with workshop shapes and side-by-side pairs gives the same bytes without a search', () => {
    for (const [id, kind] of [['production-pack-red-compact', '"shape"'], ['military-pack-yellow-compact', '"pair"']] as const) {
      const entry = stackedRowLibrary.entries.find((own) => own.id === id)!;
      const input = {
        intent: intentOf({}, entry.beltTier as 'yellow' | 'red'), catalog, prototypes: stackedRowLibrary.prototypes, partition: entry.partition!, label: id,
        records: new Map(entry.workshops.map((workshop) => [workshop.id, workshop])),
        shapes: new Map(entry.workshops.flatMap((workshop) => (rowShapes[`${id}--${workshop.id}`] ? [[workshop.id, rowShapes[`${id}--${workshop.id}`]!] as const] : [])))
      };
      const found = arrangeFactory(input, [{ type: id, workshops: entry.workshops.map((workshop) => workshop.id) }], ({ floor: own }) => JSON.stringify(own).includes(kind), { effort: 0.3 })!;
      const floor = JSON.parse(JSON.stringify(found.floor)) as typeof found.floor;
      expect(replayFloor(input, floor).blueprint).toEqual(found.blueprint);
      expect(() => replayFloor(input, { ...floor, towers: [] })).toThrow('do not match');
    }
  }, 60_000);

  it('empty outer rows of a workshop drop off, the rest of the workshop is the same', () => {
    const entry = stackedRowLibrary.entries.find(({ beltTier, partition }) => beltTier === 'red' && partition)!;
    const [instance] = buildWorkshops({
      intent: intentOf({}, 'red'), catalog, prototypes: stackedRowLibrary.prototypes, partition: entry.partition!, label: entry.id,
      records: new Map(entry.workshops.map((workshop) => [workshop.id, workshop]))
    }).built.values();
    const { blueprint, ports } = instance!;
    expect(cropped(instance!, catalog)).toBe(instance);
    const lower = <T extends { ty: number }>(entry: T): T => ({ ...entry, ty: entry.ty + 2 });
    const loose = {
      ...instance!, ports: ports.map((own) => ({ ...own, y: own.y + 2, port: lower(own.port) })),
      blueprint: { ...blueprint, height: blueprint.height + 3, entities: blueprint.entities.map(lower), ports: blueprint.ports!.map(lower) }
    };
    const back = cropped(loose, catalog);
    expect(back.ports).toEqual(ports);
    expect({ ...back.blueprint, inputs: [], outputs: [] }).toEqual({ ...blueprint, inputs: [], outputs: [] });
    const offsets = (list: WiredBlueprint['inputs']) => list.map(({ itemId, side, offsetTile }) => `${itemId}:${side}${offsetTile}`).sort();
    expect(offsets(back.blueprint.inputs)).toEqual(offsets(blueprint.inputs));
    expect(offsets(back.blueprint.outputs)).toEqual(offsets(blueprint.outputs));
  });

  it('the cheap gap between workshops equals the exact one', () => {
    const list = stackedRowLibrary.entries.filter(({ beltTier, partition }) => beltTier === 'red' && partition).flatMap((entry) => [...buildWorkshops({
      intent: { ...intentOf({}, 'red') }, catalog, prototypes: stackedRowLibrary.prototypes, partition: entry.partition!, label: entry.id,
      records: new Map(entry.workshops.map((workshop) => [workshop.id, workshop]))
    }).built.values()]).map((instance) => ({ ...instance, copy: 0 }));
    let known = 0;
    for (const [at, upper] of list.entries()) for (const [index, lower] of list.entries()) {
      if ((at * list.length + index) % 5) continue;
      const gap = quickGap(upper, lower, catalog);
      if (gap === undefined) continue;
      known++;
      expect(gap, `${upper.workshop} / ${lower.workshop}`).toBe(seamGap(upper, lower, catalog));
    }
    expect(known).toBeGreaterThan(200);
  }, 60_000);

  it('the recorded stack stays if the columns are not smaller: the same bytes', async () => {
    const intent = intentOf({ 'processing-unit': 2 }, 'red');
    const encode = (bp: WiredBlueprint) => codec.encode(exportable(bp, catalog), catalog);
    expect(encode((await compose(intent, { arrangement: 'smallest' }))!)).toBe(encode((await compose(intent))!));
  }, 60_000);
});
