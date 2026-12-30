import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createStampValidation, getEntityFootprint } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { areaBreakdown } from '../../engine-bench/src/breakdown.js';
import { runIntent, sumArea } from '../../engine-bench/src/bench.js';
import { layoutMetrics, regularityMetrics, tileKind } from '../../engine-bench/src/metrics.js';
import type { LayoutMetrics, RegularityMetrics } from '../../engine-bench/src/metrics.js';
import { bookIntent } from '../../engine-bench/src/scenarios.js';
import { emitBlueprint, verticals } from '../../../packages/engine/src/rows/emit.js';
import { rebuild } from '../../../packages/engine/src/rows/replay.js';
import type { Routing } from '../../../packages/engine/src/rows/route.js';
import { workRoot } from './ingame.js';
import { levelsOf, levelsTable } from './levels.js';
import { problemFor, readPlacement, scenarioById } from './problem.js';
import { WORKSHOPS } from './workshops.js';
import { composeFactory, readFactory } from './factory.js';

export const PROBE_SCENARIOS = [
  'automation-pack-red-compact', 'military-pack-red-compact', 'chemical-pack-red-compact', 'production-pack-red-compact', 'pu2-red-compact-d1'
];

/** Area breakdown common to both composers: every tile in exactly one cell. */
export interface Split {
  /** Blocks: in rows — machines, beacons and inserters within a row; in the old one — stamp rectangles (with their empty space). */
  blocks: number;
  blocksEmpty: number;
  belts: number;
  pipes: number;
  poles: number;
  /** Empty space in channels between rows (blocks) and in margins. */
  channelsEmpty: number;
  /** Empty space due to unequal row lengths or block shape. */
  edges: number;
}

/** A row together with its inserter rows is a "block" of the row composer: the same as a stamp holds inside. */
export function splitRows(blueprint: WiredBlueprint, routing: Routing, padLeft: number, catalog: IGameDataCatalog): Split {
  const { width, height } = blueprint;
  const kinds = new Array<ReturnType<typeof tileKind> | undefined>(width * height);
  for (const entity of blueprint.entities) {
    const size = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dy = 0; dy < size.height; dy++) for (let dx = 0; dx < size.width; dx++) {
      kinds[(entity.ty + dy) * width + entity.tx + dx] = tileKind(catalog, entity.prototypeId);
    }
  }
  const { rowY } = verticals(routing);
  const split: Split = { blocks: 0, blocksEmpty: 0, belts: 0, pipes: 0, poles: 0, channelsEmpty: 0, edges: 0 };
  for (let y = 0; y < height; y++) {
    const row = rowY.findIndex((top, index) => y >= top - 1 && y <= top + routing.geometry.rowHeights[index]!);
    for (let x = 0; x < width; x++) {
      const kind = kinds[y * width + x];
      const inside = row >= 0 && x >= padLeft && x < routing.geometry.rowEnds[row]!;
      if (inside) {
        split.blocks++;
        if (!kind) split.blocksEmpty++;
      } else if (kind === 'belt') split.belts++;
      else if (kind === 'pipe') split.pipes++;
      else if (kind === 'pole') split.poles++;
      else if (row >= 0) split.edges++;
      else split.channelsEmpty++;
    }
  }
  return split;
}

const percent = (value: number) => `${(100 * value).toFixed(0)} %`;
const decimal = (value: number, digits: number) => value.toFixed(digits);

/** Regularity table row (definition — `tools/engine-bench/README.md`). */
function regularityLine(id: string, name: string, regularity: RegularityMetrics, layout: LayoutMetrics): string {
  return `| \`${id}\` | ${name} | ${regularity.machineCount} | ${percent(regularity.rowShare)} | ${decimal(regularity.axesPerMachine, 2)} | ${
    decimal(layout.turnsPer100BeltTiles, 1)} | ${percent(regularity.straightBeltShare)} |`;
}
const times = (value: number) => `×${value.toFixed(2)}`;
const number = (value: number) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export async function report(ids: readonly string[] | undefined, catalog: IGameDataCatalog): Promise<void> {
  const rows: string[] = [];
  const splits: string[] = [];
  const levels: string[] = [];
  const workshops: string[] = [];
  const regularity: string[] = [];
  const data: unknown[] = [];
  const now = () => performance.now();
  await runIntent(scenarioById(PROBE_SCENARIOS[0]!).intent, catalog);
  for (const id of ids ?? PROBE_SCENARIOS) {
    const scenario = scenarioById(id);
    const book = await runIntent(bookIntent(scenario.intent), catalog);
    if (!book.ok) throw new Error(`${id}: book failed (${book.message})`);
    const bookArea = sumArea(book.artifact);
    const old = await runIntent(scenario.intent, catalog, now);
    if (!old.ok) throw new Error(`${id}: compact factory failed (${old.message})`);
    const spatial = old.artifact.blocks[0]!.spatial;
    const oldArea = spatial.width * spatial.height;
    const oldLayout = layoutMetrics([spatial], catalog);
    const parts = areaBreakdown(spatial, catalog)!;
    const oldSplit: Split = {
      blocks: parts.stampTiles, blocksEmpty: parts.stampEmpty, belts: parts.corridor.belt, pipes: parts.corridor.pipe,
      poles: parts.corridor.pole + parts.corridor.other, channelsEmpty: parts.channelExcess + parts.channelUsed + parts.marginExcess + parts.marginUsed, edges: parts.holes
    };
    const line = (name: string, size: string, area: number, empty: number, entities: number, seconds: number, issues: string) =>
      `| \`${id}\` | ${name} | ${size} = ${number(area)} | ${times(area / bookArea)} | ${percent(empty)} | ${number(entities)} | ${seconds.toFixed(2)} | ${issues} |`;
    const splitLine = (name: string, area: number, split: Split) =>
      `| \`${id}\` | ${name} | ${[split.blocks, split.blocksEmpty, split.belts, split.pipes, split.poles, split.channelsEmpty, split.edges].map(number).join(' | ')} | ${number(area)} |`;
    rows.push(`| \`${id}\` | book | ${number(bookArea)} | ×1,00 | ${percent(layoutMetrics(book.artifact.blocks.map((block) => block.spatial), catalog).emptyShare)} | ${
      number(book.artifact.blocks.reduce((sum, block) => sum + block.spatial.entities.length, 0))} | — | — |`);
    rows.push(line('current', `${spatial.width}×${spatial.height}`, oldArea, oldLayout.emptyShare, spatial.entities.length, old.ms / 1000, '0'));
    splits.push(splitLine('current', oldArea, oldSplit));
    const oldRegularity = regularityMetrics([spatial], catalog);
    regularity.push(regularityLine(id, 'current', oldRegularity, oldLayout));
    const stored = readPlacement(id);
    const factory = stored ? undefined : readFactory(id);
    if (factory) {
      // Factory from workshops of the automatic split: stack, trunk, limiters.
      const started = now();
      const { blueprint, trunk } = await composeFactory(scenario, catalog, factory.order, factory.mouth);
      const composeMs = now() - started;
      const errors = createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error');
      const area = blueprint.width * blueprint.height;
      const layout = layoutMetrics([blueprint], catalog);
      rows.push(line('rows, two levels', `${blueprint.width}×${blueprint.height}`, area, layout.emptyShare, blueprint.entities.length, composeMs / 1000,
        errors.length ? `${errors.length}: ${[...new Set(errors.map(({ code }) => code))].join(', ')}` : '0'));
      const rowRegularity = regularityMetrics([blueprint], catalog);
      regularity.push(regularityLine(id, 'rows, two levels', rowRegularity, layout));
      const target = scenario.intent.targets![0]!.itemId;
      const [oldLevels, rowLevels] = [levelsOf(spatial, target, catalog), levelsOf(blueprint, target, catalog)];
      levels.push(...levelsTable(id, [['current', oldLevels], ['rows, two levels', rowLevels]]));
      data.push({ id, oldLevels, rowLevels, bookArea, oldArea, oldMs: old.ms, area, errors: errors.length, entities: blueprint.entities.length, composeMs,
        trunk: trunk.tracks, order: factory.order, regularity: rowRegularity, oldRegularity });
    }
    if (!stored) {
      rows.push(`| \`${id}\` | rows | not built | — | — | — | — | — |`);
      let total = 0;
      let complete = true;
      for (const { id: workshop, copies } of WORKSHOPS[id] ?? []) {
        const part = readPlacement(`${id}--${workshop}`);
        if (!part) {
          complete = false;
          workshops.push(`| \`${id}\` | \`${workshop}\` | ${copies} | not built | — | — | — | — |`);
          continue;
        }
        const problem = await problemFor(scenario, catalog, part.share, part.orePorts, workshop);
        const { placement, routing } = rebuild(part, problem, catalog);
        const blueprint = emitBlueprint(problem, placement, routing, catalog, workshop, part.reserves);
        const errors = createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error').length;
        const area = blueprint.width * blueprint.height;
        total += copies * area;
        workshops.push(`| \`${id}\` | \`${workshop}\` | ${copies} | ${blueprint.width}×${blueprint.height} = ${number(area)} | ${problem.machines.length} | ${
          percent(layoutMetrics([blueprint], catalog).emptyShare)} | ${blueprint.ports!.length} | ${errors} |`);
      }
      if (complete && total) workshops.push(`| \`${id}\` | **sum of workshops without links between them (estimate)** | | **${number(total)}** (${times(total / bookArea)}; current ${number(oldArea)}) | | | | |`);
      continue;
    }
    const problem = await problemFor(scenario, catalog, stored.share, stored.orePorts);
    const started = now();
    const { placement, routing } = rebuild(stored, problem, catalog);
    const blueprint = emitBlueprint(problem, placement, routing, catalog, id, stored.reserves);
    const rebuildMs = now() - started;
    const errors = createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error').length;
    const area = blueprint.width * blueprint.height;
    const layout = layoutMetrics([blueprint], catalog);
    const split = splitRows(blueprint, routing, placement.padLeft, catalog);
    rows.push(line('rows', `${blueprint.width}×${blueprint.height}`, area, layout.emptyShare, blueprint.entities.length, stored.search.seconds, String(errors)));
    splits.push(splitLine('rows', area, split));
    const rowRegularity = regularityMetrics([blueprint], catalog);
    regularity.push(regularityLine(id, 'rows', rowRegularity, layout));
    const target = scenario.intent.targets![0]!.itemId;
    const [oldLevels, rowLevels] = [levelsOf(spatial, target, catalog), levelsOf(blueprint, target, catalog)];
    levels.push(...levelsTable(id, [['current', oldLevels], ['rows', rowLevels]]));
    data.push({ id, oldLevels, rowLevels, bookArea, oldArea, oldMs: old.ms, area, errors, entities: blueprint.entities.length, rebuildMs, tracks: routing.channels.map(({ solution }) => solution.tracks), split, oldSplit, search: stored.search, regularity: rowRegularity, oldRegularity });
  }
  const text = [
    '| Scenario | Composer | Area, tiles | Factor | Empty | Entities | Time, s | Errors |', '|---|---|---:|---:|---:|---:|---:|---:|', ...rows, '',
    '| Scenario | Composer | Blocks (rows) | of which empty | Belts in channels | Pipes in channels | Poles and other | Empty in channels and margins | Uneven edges, holes | Total |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|', ...splits, '',
    '| Scenario | Composer | Machines | In repeating rows | Axes per machine | Turns per 100 tiles | Straight belts |',
    '|---|---|---:|---:|---:|---:|---:|', ...regularity, '',
    '| Scenario | Tier | Current composer | Rows |', '|---|---|---|---|', ...levels, '',
    '| Scenario | Workshop | Copies | Area, tiles | Machines | Empty | Ports | Errors |', '|---|---|---:|---:|---:|---:|---:|---:|', ...workshops, ''
  ].join('\n');
  console.log(text);
  mkdirSync(workRoot, { recursive: true });
  writeFileSync(path.join(workRoot, 'report.md'), text);
  writeFileSync(path.join(workRoot, 'report.json'), JSON.stringify(data, null, 1));
}

