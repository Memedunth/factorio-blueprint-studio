import { getEntityFootprint, LaneFlowValidationRule, portNearLane } from '@fbs/engine';
import type { BlockLink, BlockPort, CardinalDir, IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Stamp audit: port sides and offsets, extra ports, lane contents, row pitch, edge hazards for joining, and
 * "one port -> one port" pairs with an estimate of how many of them mirroring unlocks. It only measures.
 */
export interface AuditRow {
  block: string;
  stamp: string;
  width: number;
  height: number;
  /** Sides of inputs and outputs, for example `in:W out:E`. */
  pattern: string;
  ports: number;
  /** `⌈flow / belt⌉` per resource and direction; a fluid is 1. */
  need: number;
  outputs: number;
  /** Item outputs where the whole flow is on one lane. */
  outputsOneLane: number;
  inputs: number;
  /** Item inputs where the machines empty one lane first. */
  inputsNearLane: number;
  /** Most frequent pitch between machines in a row (`x8` is horizontal, 8 tiles), `-` if none. */
  pitch: string;
  /** A beacon reaches machines past the block edge. */
  beaconEdge: boolean;
  /** An inserter picks up or drops past the edge. */
  inserterEdge: boolean;
  /** A belt that is not a port faces past the edge. */
  beltEdge: boolean;
  /** A pipe on the edge that is not a port. */
  pipeEdge: boolean;
  /** Without fluid: mirroring does not change the fluid ports of the machines. */
  mirrorSafe: boolean;
}

const machineCategories = new Set(['furnace', 'assembler', 'chemical-plant', 'oil-refinery', 'lab', 'rocket-silo', 'centrifuge']);
const pipeCategories = new Set(['pipe', 'underground-pipe', 'pump', 'storage-tank']);
const beltCategories = new Set(['belt', 'underground-belt', 'splitter']);
const step: Record<CardinalDir, readonly [number, number]> = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] };

function modalPitch(points: ReadonlyArray<{ tx: number; ty: number }>): string {
  const best = (key: 'tx' | 'ty', other: 'tx' | 'ty') => {
    const lines = new Map<number, number[]>();
    for (const point of points) lines.set(point[other], [...lines.get(point[other]) ?? [], point[key]]);
    const deltas = new Map<number, number>();
    for (const values of lines.values()) {
      values.sort((a, b) => a - b);
      for (let i = 1; i < values.length; i++) deltas.set(values[i]! - values[i - 1]!, (deltas.get(values[i]! - values[i - 1]!) ?? 0) + 1);
    }
    return [...deltas].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
  };
  const x = best('tx', 'ty');
  const y = best('ty', 'tx');
  if (!x && !y) return '-';
  return (x?.[1] ?? 0) >= (y?.[1] ?? 0) ? `x${x![0]}` : `y${y![0]}`;
}

export function auditBlock(block: string, stamp: string, spatial: SpatialBlueprintIR, catalog: IGameDataCatalog): AuditRow {
  const ports = spatial.ports ?? [];
  const sides = (direction: BlockPort['direction']) => [...new Set(ports.filter((port) => port.direction === direction).map(({ side }) => side))].sort().join('');
  const groups = new Map<string, BlockPort[]>();
  for (const port of ports) {
    const key = `${port.direction}:${port.resourceId}`;
    groups.set(key, [...groups.get(key) ?? [], port]);
  }
  let need = 0;
  for (const group of groups.values()) {
    const rate = group.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0);
    need += group[0]!.kind === 'fluid' ? 1 : Math.max(1, Math.ceil(rate / group[0]!.capacity - 1e-9));
  }
  const outputs = ports.filter(({ direction, kind }) => direction === 'out' && kind === 'item');
  let outputsOneLane = 0;
  if (outputs.length) {
    const lanes = new LaneFlowValidationRule().outputLanes(spatial, catalog);
    for (const { id } of outputs) {
      const [right, left] = lanes.get(id) ?? [0, 0];
      if (Math.min(right, left) <= 1e-9 && right + left > 1e-9) outputsOneLane++;
    }
  }
  const inputs = ports.filter(({ direction, kind }) => direction === 'in' && kind === 'item');
  const inputsNearLane = inputs.filter((port) => portNearLane(spatial, port, catalog) !== undefined).length;
  const portTiles = new Set(ports.map(({ tx, ty }) => `${tx},${ty}`));
  const fluidRecipe = (spatial.production ?? []).some(({ inputs: ins, outputs: outs }) => ins.some(({ isFluid }) => isFluid) || outs.some(({ isFluid }) => isFluid));
  const row: AuditRow = {
    block, stamp, width: spatial.width, height: spatial.height, pattern: `in:${sides('in') || '-'} out:${sides('out') || '-'}`,
    ports: ports.length, need, outputs: outputs.length, outputsOneLane, inputs: inputs.length, inputsNearLane,
    pitch: modalPitch(spatial.entities.filter((entity) => machineCategories.has(catalog.getEntity(entity.prototypeId).category))),
    beaconEdge: false, inserterEdge: false, beltEdge: false, pipeEdge: false,
    mirrorSafe: !ports.some(({ kind }) => kind === 'fluid') && !fluidRecipe
  };
  const outside = (x: number, y: number) => x < 0 || y < 0 || x >= spatial.width || y >= spatial.height;
  for (const entity of spatial.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    const radius = prototype.beaconProfile?.supplyRadius;
    if (radius && outside(entity.tx - radius, entity.ty - radius)) row.beaconEdge = true;
    if (radius && outside(entity.tx + width + radius - 1, entity.ty + height + radius - 1)) row.beaconEdge = true;
    if (prototype.category === 'inserter') {
      const [dx, dy] = step[entity.dir];
      const reach = entity.prototypeId.includes('long') ? 2 : 1;
      if (outside(entity.tx + reach * dx, entity.ty + reach * dy) || outside(entity.tx - reach * dx, entity.ty - reach * dy)) row.inserterEdge = true;
    }
    const onEdge = entity.tx === 0 || entity.ty === 0 || entity.tx + width === spatial.width || entity.ty + height === spatial.height;
    const port = portTiles.has(`${entity.tx},${entity.ty}`);
    if (pipeCategories.has(prototype.category)) {
      row.mirrorSafe = false;
      if (onEdge && !port) row.pipeEdge = true;
    }
    if (beltCategories.has(prototype.category) && onEdge && !port) {
      const [dx, dy] = step[entity.dir];
      if (outside(entity.tx + dx, entity.ty + dy)) row.beltEdge = true;
    }
  }
  return row;
}

/** Table by stamp (Markdown). */
export function renderAudit(rows: readonly AuditRow[]): string {
  const byStamp = new Map<string, AuditRow[]>();
  for (const row of rows) byStamp.set(row.stamp, [...byStamp.get(row.stamp) ?? [], row]);
  const tally = (values: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([value, count]) => `${value}×${count}`).join(', ');
  };
  const lines = [
    '| Stamp | Blocks | Port sides | Ports / needed (extra) | Outputs on one lane | Inputs with near lane | Row pitch | Beacon past edge | Inserter past edge | Belt past edge | Pipe on edge | Without fluid |',
    '|---|---:|---|---:|---:|---:|---|---:|---:|---:|---:|---:|'
  ];
  for (const [stamp, list] of [...byStamp].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    const sum = (pick: (row: AuditRow) => number) => list.reduce((total, row) => total + pick(row), 0);
    const count = (pick: (row: AuditRow) => boolean) => list.filter(pick).length;
    lines.push(`| ${stamp} | ${list.length} | ${tally(list.map(({ pattern }) => pattern))} | ${sum(({ ports }) => ports)} / ${sum(({ need }) => need)} (+${
      sum(({ ports, need }) => ports - need)}) | ${sum(({ outputsOneLane }) => outputsOneLane)}/${sum(({ outputs }) => outputs)} | ${
      sum(({ inputsNearLane }) => inputsNearLane)}/${sum(({ inputs }) => inputs)} | ${tally(list.map(({ pitch }) => pitch))} | ${
      count(({ beaconEdge }) => beaconEdge)} | ${count(({ inserterEdge }) => inserterEdge)} | ${count(({ beltEdge }) => beltEdge)} | ${
      count(({ pipeEdge }) => pipeEdge)} | ${count(({ mirrorSafe }) => mirrorSafe)} |`);
  }
  const total = (pick: (row: AuditRow) => number) => rows.reduce((sum, row) => sum + pick(row), 0);
  lines.push('', `Total blocks ${rows.length}, ports ${total(({ ports }) => ports)}, needed ${total(({ need }) => need)}.`);
  return lines.join('\n');
}

export interface PairCensus {
  /** Links without branching with one port of the resource on each side: `from->to:resource`. */
  pairs: string[];
  /** Places in block stars (every pair is in two stars). */
  slots: number;
  /** Largest number of pairs that simultaneously reach the faces of their stars without and with partner mirroring. */
  withoutMirror: number;
  withMirror: number;
}

const external = new Set(['RAW_INPUT', 'FINAL_OUTPUT', 'SURPLUS_OUTPUT']);
const opposite: Record<CardinalDir, CardinalDir> = { N: 'S', S: 'N', E: 'W', W: 'E' };
const clockwise: Record<CardinalDir, CardinalDir> = { N: 'E', E: 'S', S: 'W', W: 'N' };

/**
 * "One port -> one port" pairs and the mirroring estimate in the star of each block: a partner turns so that its port
 * faces the block's port and takes a segment of its own length along the block face; partners on one face do not overlap,
 * partners on adjacent faces do not both run past the shared corner. Global consistency of the stars is not checked.
 */
export function pairCensus(blocks: ReadonlyMap<string, SpatialBlueprintIR>, links: readonly BlockLink[]): PairCensus {
  const fanOut = new Map<string, number>();
  const fanIn = new Map<string, number>();
  for (const { fromBlockId, toBlockId, itemId } of links) {
    fanOut.set(`${fromBlockId}:${itemId}`, (fanOut.get(`${fromBlockId}:${itemId}`) ?? 0) + 1);
    fanIn.set(`${toBlockId}:${itemId}`, (fanIn.get(`${toBlockId}:${itemId}`) ?? 0) + 1);
  }
  const portsOf = (block: string, direction: BlockPort['direction'], resource: string) =>
    (blocks.get(block)?.ports ?? []).filter((port) => port.direction === direction && port.resourceId === resource);
  const pairs: Array<{ from: string; to: string; out: BlockPort; in: BlockPort }> = [];
  for (const { fromBlockId, toBlockId, itemId } of links) {
    if (external.has(fromBlockId) || external.has(toBlockId)) continue;
    if (fanOut.get(`${fromBlockId}:${itemId}`) !== 1 || fanIn.get(`${toBlockId}:${itemId}`) !== 1) continue;
    const out = portsOf(fromBlockId, 'out', itemId);
    const into = portsOf(toBlockId, 'in', itemId);
    if (out.length === 1 && into.length === 1) pairs.push({ from: fromBlockId, to: toBlockId, out: out[0]!, in: into[0]! });
  }
  let slots = 0;
  let withoutMirror = 0;
  let withMirror = 0;
  for (const [id, spatial] of blocks) {
    const star = pairs.flatMap((pair) => pair.from === id ? [{ own: pair.out, other: pair.in, partner: pair.to }]
      : pair.to === id ? [{ own: pair.in, other: pair.out, partner: pair.from }] : []);
    if (!star.length) continue;
    slots += star.length;
    const placed = star.map(({ own, other, partner }) => {
      const block = blocks.get(partner)!;
      let [w, h, x, y, side] = [block.width, block.height, other.tx, other.ty, other.side];
      for (let turn = 0; turn < 4 && side !== opposite[own.side]; turn++) {
        [x, y] = [h - y - 1, x];
        [w, h] = [h, w];
        side = clockwise[side];
      }
      const vertical = side === 'E' || side === 'W';
      const ownVertical = own.side === 'E' || own.side === 'W';
      return { side: own.side, at: ownVertical ? own.ty : own.tx, extent: ownVertical ? spatial.height : spatial.width,
        length: vertical ? h : w, offset: vertical ? y : x };
    });
    const corner = (a: CardinalDir, b: CardinalDir, low: boolean) => {
      const pair = new Set([a, b]);
      return low ? pair.has('N') && pair.has('W') : pair.has('S') && pair.has('E');
    };
    const most = (mirror: boolean) => {
      let best = 0;
      for (let mask = 1; mask < 1 << placed.length; mask++) {
        const chosen = placed.filter((_, index) => (mask >> index) & 1);
        if (chosen.length <= best) continue;
        for (let flips = 0; flips < (mirror ? 1 << chosen.length : 1); flips++) {
          const spans = chosen.map((entry, index) => {
            const offset = (flips >> index) & 1 ? entry.length - 1 - entry.offset : entry.offset;
            const start = entry.at - offset;
            return { side: entry.side, start, end: start + entry.length, extent: entry.extent };
          });
          const fits = spans.every((a, i) => spans.every((b, j) => j <= i || (a.side === b.side ? a.end <= b.start || b.end <= a.start
            : !(a.start < 0 && b.start < 0 && corner(a.side, b.side, true)) && !(a.end > a.extent && b.end > b.extent && corner(a.side, b.side, false)))));
          if (fits) {
            best = chosen.length;
            break;
          }
        }
      }
      return best;
    };
    withoutMirror += most(false);
    withMirror += most(true);
  }
  return { pairs: pairs.map(({ from, to, out }) => `${from}->${to}:${out.resourceId}`), slots, withoutMirror, withMirror };
}
