import { BlueprintCodec } from '@fbs/engine';
import type { BeltTier, BlockPort, CardinalDir, ExportArtifact, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import type { ScenarioReport } from './report.js';

/**
 * Measurement for the `PassingConsumerRule` factor: a row "furnaces → consumer inserter → one more furnace onto the same
 * lane". The belt does not queue at the inserter, so it takes only what it can grab from the flow. One row is one book
 * blueprint: planned supply sets the flow past the inserter, and its take is seen from the cycles of the machine it feeds.
 */
const plateId = 'iron-plate';
const oreId = 'iron-ore';
const furnaceId = 'electric-furnace';
const tiers = ['yellow', 'red', 'blue'] as const satisfies readonly BeltTier[];
/** Ratio "flow past the inserter / inserter plan". */
export const passingRatios = [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3, 3.5, 4, 5, 6] as const;
/** No more furnaces: on a dense lane their own inserters cannot keep up, only a belt gives such a flow. */
const maxFurnaces = 16;

/** Tiles from the inserter to the belt; the other inserters stand next to it. */
const armReach: Readonly<Record<string, number>> = { 'long-handed-inserter': 2 };

type Lane = 'near' | 'far';
/** `furnaces` — furnace inserters put the plates, as in a factory row; `belt` — an even flow side-loaded. */
type Source = 'furnaces' | 'belt';

/** The machine the inserter feeds: its need is the inserter plan. `hungry` — need above the inserter's cap: it takes all it can. */
interface Consumer {
  machineId: string;
  recipeId: string;
  hungry?: boolean;
}

export const passingArms: Readonly<Record<string, readonly Consumer[]>> = {
  inserter: [
    { machineId: furnaceId, recipeId: 'steel-plate' },
    { machineId: 'assembling-machine-2', recipeId: 'iron-gear-wheel', hungry: true }
  ],
  'long-handed-inserter': [
    { machineId: furnaceId, recipeId: 'steel-plate' },
    { machineId: 'assembling-machine-1', recipeId: 'pipe' },
    { machineId: 'assembling-machine-2', recipeId: 'iron-gear-wheel', hungry: true }
  ],
  'fast-inserter': [
    { machineId: 'assembling-machine-2', recipeId: 'pipe' },
    { machineId: 'assembling-machine-1', recipeId: 'iron-gear-wheel' },
    { machineId: 'assembling-machine-3', recipeId: 'iron-gear-wheel', hungry: true }
  ],
  'bulk-inserter': [
    { machineId: 'assembling-machine-3', recipeId: 'pipe' },
    { machineId: 'assembling-machine-2', recipeId: 'iron-gear-wheel' },
    { machineId: 'assembling-machine-3', recipeId: 'iron-gear-wheel' },
    { machineId: 'assembling-machine-2', recipeId: 'iron-chest', hungry: true }
  ]
};

export interface PassingRow {
  id: string;
  armId: string;
  consumer: Consumer;
  tier: BeltTier;
  lane: Lane;
  source: Source;
  ratio: number;
  /** Inserter plan, items/s; for a hungry machine the catalog cap of the inserter. */
  take: number;
  /** Plates per consumer recipe cycle. */
  perCraft: number;
}

export function passingRows(armId: string, catalog: IGameDataCatalog): PassingRow[] {
  const rows: PassingRow[] = [];
  const furnaceRate = smeltingRate(catalog);
  for (const consumer of passingArms[armId] ?? []) {
    const recipe = catalog.getRecipe(consumer.recipeId);
    const perCraft = recipe.ingredients.find(({ itemId }) => itemId === plateId)!.amount;
    const take = consumer.hungry ? catalog.getEntity(armId).beltItemsPerSecond!
      : catalog.getEntity(consumer.machineId).craftingSpeed! / recipe.craftTimeSec * perCraft;
    for (const tier of tiers) for (const lane of ['near', 'far'] as const) for (const source of ['furnaces', 'belt'] as const) {
      for (const ratio of passingRatios) {
        const flow = take * ratio;
        // Downstream one more furnace puts onto the same lane, so the lane must hold it too.
        if (flow + furnaceRate > catalog.getBeltThroughput(tier) / 2) continue;
        if (source === 'furnaces' && Math.ceil(flow / furnaceRate - 1e-9) > maxFurnaces) continue;
        const kind = `${consumer.machineId}-${consumer.recipeId}`;
        rows.push({ id: `${armId}|${kind}|${tier}|${lane}|${source}|${ratio}`, armId, consumer, tier, lane, source, ratio, take, perCraft });
      }
    }
  }
  return rows;
}

function smeltingRate(catalog: IGameDataCatalog): number {
  const recipe = catalog.getRecipe(plateId);
  return catalog.getEntity(furnaceId).craftingSpeed! / recipe.craftTimeSec * recipe.results[0]!.amount;
}

/**
 * The row blueprint. The plate belt runs east; furnaces stand north of it and their inserters put onto the far, south,
 * lane. A consumer on the south takes from its near lane (`near`), one on the north from the far lane (`far`).
 */
export function passingRowLayout(row: PassingRow, catalog: IGameDataCatalog): SpatialBlueprintIR {
  const entities: PlacedEntity[] = [];
  const ports: BlockPort[] = [];
  const belt = catalog.getBeltEntityId(row.tier);
  const capacity = catalog.getBeltThroughput(row.tier);
  const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir = 'N', recipeId?: string) => {
    entities.push({ id: entities.length + 1, prototypeId, tx, ty, dir, ...(recipeId && { recipeId }) });
  };
  const port = (id: string, side: CardinalDir, tx: number, ty: number, direction: BlockPort['direction'], resourceId: string, ratePerSecond: number) =>
    ports.push({ id, side, tx, ty, direction, resourceId, kind: 'item', ratePerSecond, capacity });
  const plateY = 7;
  const firstX = 3;
  const flow = row.take * row.ratio;
  const furnaceRate = smeltingRate(catalog);
  const upstream = row.source === 'furnaces' ? Math.ceil(flow / furnaceRate - 1e-9) : 0;
  const poles = (tx: number, ...rows: number[]) => { for (const ty of rows) put('medium-electric-pole', tx, ty); };
  const furnace = (tx: number) => {
    put('inserter', tx + 1, 2);
    put(furnaceId, tx, 3);
    put('inserter', tx + 1, 6);
  };

  const consumerX = firstX + 3 * upstream + 1;
  const downstreamX = consumerX + 4;
  const width = downstreamX + 6;
  const reach = armReach[row.armId] ?? 1;
  const south = row.lane === 'near';
  const height = south ? plateY + reach + 6 : plateY + 3;
  for (let tx = 0; tx < width; tx++) put(belt, tx, plateY, 'E');
  if (row.source === 'furnaces') {
    for (let tx = 0; tx < consumerX - 2; tx++) put(belt, tx, 1, 'E');
    for (let index = 0; index < upstream; index++) {
      furnace(firstX + 3 * index);
      if (index % 2 === 0) poles(firstX + 3 * index + 2, 2, 6);
    }
    port('flow', 'W', 0, 1, 'in', oreId, flow);
  } else {
    // Side-loading from the south puts both lanes onto the south one, the same as the furnace inserters.
    for (let ty = height - 1; ty > plateY; ty--) put(belt, 1, ty, 'N');
    port('flow', 'S', 1, height - 1, 'in', plateId, flow);
  }

  // Consumer: inserter, machine, output inserter, belt to a port on the perimeter.
  const step = south ? 1 : -1;
  const armDir: CardinalDir = south ? 'N' : 'S';
  const armY = plateY + step * reach;
  put(row.armId, consumerX + 1, armY, armDir);
  put(row.consumer.machineId, consumerX, south ? armY + 1 : armY - 3, 'N', row.consumer.recipeId);
  const outY = armY + step * 4;
  put('bulk-inserter', consumerX + 1, outY, armDir);
  for (let ty = outY + step; south ? ty < height : ty >= 0; ty += step) put(belt, consumerX + 1, ty, south ? 'S' : 'N');
  port('product', south ? 'S' : 'N', consumerX + 1, south ? height - 1 : 0, 'out', catalog.getRecipe(row.consumer.recipeId).results[0]!.itemId, 0);
  poles(consumerX + 2, armY, outY);

  furnace(downstreamX);
  poles(downstreamX + 2, 2, 6);
  for (const ty of [0, 1]) put(belt, downstreamX + 1, ty, 'S');
  port('downstream', 'N', downstreamX + 1, 0, 'in', oreId, furnaceRate);
  port('passed', 'E', width - 1, plateY, 'out', plateId, 0);
  // The game takes a furnace's recipe from what it is fed: it is not in the blueprint.
  const placed = entities.map(({ recipeId, ...entity }) => ({ ...entity, ...(recipeId && entity.prototypeId !== furnaceId && { recipeId }) }));
  return { id: row.id, label: row.id, width, height, entities: placed, inputs: [], outputs: [], ports };
}

export function passingConsumerBook(armId: string, catalog: IGameDataCatalog): ExportArtifact {
  const layouts = passingRows(armId, catalog).map((row) => passingRowLayout(row, catalog));
  return {
    mode: 'blueprint-book', blueprintString: new BlueprintCodec().encodeBook(`PassingConsumerRule: ${armId}`, layouts, catalog),
    blocks: layouts.map((spatial) => ({ blockId: spatial.id, label: spatial.label, spatial, blueprintString: '' }))
  };
}

/** Measured: the actual flow past the inserter and how much it took, items/s. */
export interface PassingMeasure extends PassingRow {
  flow: number;
  taken: number;
}

export function passingMeasures(armId: string, report: ScenarioReport, catalog: IGameDataCatalog): PassingMeasure[] {
  const blueprints = new Map(report.blueprints.map((blueprint) => [blueprint.id, blueprint]));
  return passingRows(armId, catalog).flatMap((row) => {
    const blueprint = blueprints.get(row.id);
    const rate = (id: string) => blueprint?.ports.find(({ port }) => port.id === id)?.actual;
    const [flow, passed] = [rate('flow'), rate('passed')];
    if (!blueprint || flow === undefined || passed === undefined) return [];
    // Belt balance is more precise than cycles: a steel furnace takes 5 plates per cycle. All that furnaces made went by.
    const smelted = blueprint.machines.find(({ recipe }) => recipe === plateId)!.actualCrafts;
    return [{ ...row, flow, taken: smelted + (row.source === 'belt' ? flow : 0) - passed }];
  });
}

/** Smallest ratio from which on the inserter takes at least 99 % of its plan. */
const enough = 0.99;

export function passingTable(armId: string, report: ScenarioReport, catalog: IGameDataCatalog): string[] {
  const measures = passingMeasures(armId, report, catalog);
  const groups = new Map<string, PassingMeasure[]>();
  for (const measure of measures) {
    const key = [measure.consumer.machineId, measure.consumer.recipeId, measure.tier, measure.lane, measure.source].join('|');
    groups.set(key, [...(groups.get(key) ?? []), measure]);
  }
  const lines = [
    `  Share of the plan taken by ${armId} (catalog cap ${catalog.getEntity(armId).beltItemsPerSecond}/s), by the ratio "flow past the inserter / plan"`,
    `  ${['Plan/s', 'Belt', 'Lane', 'Flow', ...passingRatios.map((ratio) => `×${ratio}`), '≥99 %'].map((cell) => cell.padStart(9)).join('')}`
  ];
  for (const group of groups.values()) {
    const [first] = group;
    const cells = passingRatios.map((ratio) => {
      const measure = group.find((candidate) => candidate.ratio === ratio);
      return measure ? `${(measure.taken / measure.take * 100).toFixed(1)}%` : '-';
    });
    const lastShort = group.reduce((last, measure, index) => measure.taken < measure.take * enough ? index : last, -1);
    const share = group[lastShort + 1]?.ratio;
    lines.push(`  ${[
      first!.consumer.hungry ? 'hungry' : first!.take.toFixed(3), first!.tier, first!.lane, first!.source, ...cells,
      first!.consumer.hungry ? '' : share === undefined ? `>×${group.at(-1)!.ratio}` : `×${share}`
    ].map((cell) => cell.padStart(9)).join('')}`);
  }
  return lines;
}
