import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, computeBlueprintMetrics, createStampValidation, EngineOrchestrator, renderGridToAscii, ThroughputValidationRule
} from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { CardinalDir, ProductionIntent } from '@fbs/ir';
import { clockLimitMs } from '../support/machineSpeed.js';

const catalog = new VanillaCatalog();
const engine = new EngineOrchestrator();
const codec = new BlueprintCodec();
const validation = createStampValidation();
const step: Record<CardinalDir, readonly [number, number]> = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] };

const intentFor = (itemId: string, ratePerSec: number): ProductionIntent => ({
  layoutMode: 'compact-factory', targets: [{ itemId, ratePerSec }],
  options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
});

function checkBeltSpans(bp: CompactBlueprint, firstAdded: number) {
  const starts = bp.entities.filter(({ undergroundType }) => undergroundType === 'input');
  const conveyors = new Map(bp.entities.filter(({ undergroundType }) => undergroundType).map((e) => [`${e.tx},${e.ty}`, e]));
  const spans = new Map<string, number>();
  for (const e of starts) {
    const [dx, dy] = step[e.dir];
    const max = (catalog.getEntity(e.prototypeId).maxUndergroundDistance ?? 0) + 1;
    const length = Array.from({ length: max }, (_, i) => i + 1).find((offset) => {
      const partner = conveyors.get(`${e.tx + dx * offset},${e.ty + dy * offset}`);
      return partner?.dir === e.dir && partner.prototypeId === e.prototypeId;
    });
    expect(length).toBeDefined();
    expect(conveyors.get(`${e.tx + dx * length!},${e.ty + dy * length!}`)?.undergroundType).toBe('output');
    for (let offset = 0; offset <= length!; offset++) {
      const slot = `${e.tx + dx * offset},${e.ty + dy * offset}:${dx === 0 ? 'vertical' : 'horizontal'}:${e.prototypeId}`;
      const previous = spans.get(slot);
      if (e.id >= firstAdded || (previous !== undefined && previous >= firstAdded)) expect(previous).toBeUndefined();
      spans.set(slot, e.id);
    }
  }
}

function factoryMap(bp: CompactBlueprint, ascii: string): string {
  const firstAdded = 1 + bp.composition.blocks.reduce((sum, block) => sum + block.entityCount, 0);
  const corridors = new Set(bp.entities.filter(({ id }) => id >= firstAdded).map(({ tx, ty }) => `${tx},${ty}`));
  const map = Array.from({ length: Math.ceil(bp.height / 4) }, () => Array<string>(Math.ceil(bp.width / 4)).fill(' '));
  const letters: Record<string, string> = { 'advanced-oil-processing': 'R', 'heavy-oil-cracking': 'H',
    'light-oil-cracking': 'L', 'plastic-bar': 'P' };
  const rows = ascii.split('\n');
  for (let ty = 0; ty < bp.height; ty++) for (let tx = 0; tx < bp.width; tx++) {
    if (!corridors.has(`${tx},${ty}`)) continue;
    const row = map[Math.floor(ty / 4)]!;
    const index = Math.floor(tx / 4);
    const mark = 'o↑↓←→'.includes(rows[ty]![tx]!) ? '~' : '^v<>S'.includes(rows[ty]![tx]!) ? '=' : '+';
    row[index] = row[index] === ' ' || row[index] === mark ? mark : '*';
  }
  for (const { id, tx, ty, width, height } of bp.composition.blocks) {
    for (let y = ty; y < ty + height; y++) for (let x = tx; x < tx + width; x++) {
      map[Math.floor(y / 4)]![Math.floor(x / 4)] = letters[id] ?? id[0]!.toUpperCase();
    }
  }
  return map.map((row) => row.join('').trimEnd()).join('\n');
}

describe('compact factory', () => {
  it.each([
    ['electronic-circuit', 15, 3, 3_650],
    ['plastic-bar', 30, 4, 5_760],
    ['advanced-circuit', 2, 8, 5_700]
  ] as const)('builds and exports %s at %s/s', async (itemId, ratePerSec, blockCount, maxArea) => {
    const intent = intentFor(itemId, ratePerSec);
    const { artifact, trace, factoryGraph, quality } = await engine.run(intent, catalog);
    expect(artifact.mode).toBe('compact-factory');
    expect(artifact.blocks).toHaveLength(1);
    expect(trace.issues).toEqual([]);
    const bp = artifact.blocks[0]!.spatial as CompactBlueprint;
    expect(validation.run(bp, catalog)).toEqual([]);
    expect(quality.factory).toMatchObject({ area: bp.width * bp.height, entityCount: bp.entities.length });
    expect(Object.keys(quality.blocks)).toEqual(trace.plan.blocks.map(({ id }) => id));
    expect(bp.composition.blocks).toHaveLength(blockCount);
    expect(factoryGraph.nodes.filter(({ kind }) => kind === 'block')).toHaveLength(blockCount);
    expect(bp.ports.filter(({ direction }) => direction === 'in').map(({ resourceId }) => resourceId))
      .toEqual(expect.arrayContaining(trace.graph.rawInputs.map(({ itemId }) => itemId)));
    for (const { itemId: resourceId, ratePerSec: rawRate } of trace.graph.rawInputs) {
      expect(bp.ports.filter((port) => port.direction === 'in' && port.resourceId === resourceId)
        .reduce((sum, port) => sum + port.ratePerSecond, 0)).toBeCloseTo(rawRate);
    }
    expect(bp.ports.filter((port) => port.direction === 'out' && port.resourceId === itemId)
      .reduce((sum, port) => sum + port.ratePerSecond, 0)).toBeCloseTo(ratePerSec);
    for (const { tx, ty, side } of bp.ports) {
      expect({ N: ty === 0, E: tx === bp.width - 1, S: ty === bp.height - 1, W: tx === 0 }[side]).toBe(true);
    }
    const dto = codec.decode(artifact.blueprintString);
    expect(codec.fromDto(dto, catalog).entities).toEqual(bp.entities);
    expect(dto.blueprint.wires).toEqual([
      ...bp.powerConnections!.map(([from, to]) => [from, 5, to, 5]),
      ...bp.wires!
    ]);
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).not.toContain('?');
    const firstAdded = 1 + bp.composition.blocks.reduce((sum, { entityCount }) => sum + entityCount, 0);
    checkBeltSpans(bp, firstAdded);
    const added = bp.entities.filter(({ id }) => id >= firstAdded).map(({ prototypeId }) => catalog.getEntity(prototypeId).category);

    if (itemId === 'electronic-circuit') {
      expect(trace.selectedStamps['electronic-circuit']?.stampId).toBe('direct-insertion-circuit');
      expect(added).toContain('splitter');
      expect(ascii).toContain('S');
      const inlet = bp.ports.find(({ direction, kind }) => direction === 'in' && kind === 'item')!;
      const [dx, dy] = step[inlet.side];
      const broken = { ...bp, entities: bp.entities.filter(({ tx, ty }) => tx !== inlet.tx - dx || ty !== inlet.ty - dy) };
      expect(validation.run(broken, catalog)).toContainEqual(expect.objectContaining({ code: 'COMPACT_BELT_DISCONNECTED' }));
    } else {
      expect(bp.wires).toHaveLength(2);
      for (const [from, , to] of bp.wires!) {
        expect(bp.entities[from - 1]?.prototypeId).toBe('pump');
        expect(bp.entities[to - 1]?.prototypeId).toBe('storage-tank');
      }
      expect(added).toContain('underground-pipe');
    }
    if (itemId === 'plastic-bar') {
      const water = bp.ports.find(({ resourceId, direction }) => resourceId === 'water' && direction === 'in')!;
      const [dx, dy] = step[water.side];
      const broken = { ...bp, entities: bp.entities.filter(({ tx, ty }) => tx !== water.tx - dx || ty !== water.ty - dy) };
      expect(validation.run(broken, catalog)).toContainEqual(expect.objectContaining({ code: 'COMPACT_FLUID_DISCONNECTED' }));
      console.log(factoryMap(bp, ascii));
      console.log('Perimeter:', bp.ports.map(({ resourceId, tx, ty, side }) => [resourceId, tx, ty, side]));
    }
    const metrics = computeBlueprintMetrics(bp, catalog);
    expect(metrics.area).toBeLessThanOrEqual(maxArea);
    console.log(itemId, `${bp.width} × ${bp.height}`, metrics.area, metrics.machineDensity, metrics.entityCount, {
      belts: added.filter((type) => type === 'belt' || type === 'underground-belt' || type === 'splitter').length,
      pipes: added.filter((type) => type === 'pipe' || type === 'underground-pipe').length,
      poles: added.filter((type) => type === 'power-pole').length
    });
    expect((await engine.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);
  }, 30_000);

  // Twelve mixed blocks (smelting, oil, chemistry, circuits) composed into one factory.
  it.each([
    ['yellow belts, no modules', { beltTier: 'yellow' }],
    ['red belts, no modules', { beltTier: 'red' }],
    ['red belts, beacons with T3 modules', { beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, modulePreset: 'beaconed-t3' }]
  ] as const)('composes 2 processing-unit/s on %s', async (label, options) => {
    const intent = intentFor('processing-unit', 2);
    intent.options = { ...intent.options, ...options };
    const started = performance.now();
    const { artifact, trace } = await engine.run(intent, catalog);
    const ms = performance.now() - started;
    expect(artifact.mode).toBe('compact-factory');
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const bp = artifact.blocks[0]!.spatial as CompactBlueprint;
    expect(bp.composition.blocks).toHaveLength(11);
    expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    const dto = codec.decode(artifact.blueprintString);
    expect(codec.fromDto(dto, catalog).entities).toEqual(bp.entities);
    expect(dto.blueprint.wires).toEqual([...bp.powerConnections!.map(([from, to]) => [from, 5, to, 5]), ...bp.wires!]);
    for (const [from, , to] of bp.wires!) {
      expect(bp.entities[from - 1]?.prototypeId).toBe('pump');
      expect(bp.entities[to - 1]?.prototypeId).toBe('storage-tank');
    }
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).not.toContain('?');
    const firstAdded = 1 + bp.composition.blocks.reduce((sum, { entityCount }) => sum + entityCount, 0);
    checkBeltSpans(bp, firstAdded);
    const metrics = computeBlueprintMetrics(bp, catalog);
    if (label === 'yellow belts, no modules') {
      // The pre-lane-model layout (27 416 tiles) stacked 13/s of circuits on one 7.5/s lane; edge lane balancers cost area.
      // A limit of 10 000 ms on the reference machine, proportionally larger on a slower one (tests/support/machineSpeed.ts).
      expect(ms).toBeLessThan(clockLimitMs(10_000));
      expect(metrics.area).toBeLessThan(32_000);
      expect(bp.ports.filter(({ direction, resourceId }) => direction === 'out' && resourceId === 'processing-unit')
        .reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0)).toBeCloseTo(2);
      expect(bp.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'underground-belt')
        .every(({ prototypeId }) => prototypeId === catalog.getUndergroundBeltEntityId('yellow'))).toBe(true);
      expect(bp.entities.every(({ items }) => !items?.some(({ id }) => id.name.includes('-module')))).toBe(true);
    }
    if (label === 'red belts, no modules') expect(metrics.area).toBeLessThan(35_000);
    if ('modulePreset' in options) {
      // Horizontal DI pairing (`copper-cable -> electronic-circuit`) sets the red beaconed compact area budget at 8_500.
      expect(metrics.area).toBeLessThan(8_500);
      const cable = bp.composition.blocks.find(({ id }) => id === 'electronic-circuit')!;
      const machines = bp.entities.filter(({ recipeId }) => recipeId === 'copper-cable');
      const edge = machines[0]!;
      const beacon = bp.entities.find(({ id, prototypeId }) => id >= cable.firstEntityId
        && id < cable.firstEntityId + cable.entityCount && prototypeId === 'beacon')!;
      // An independently placed beacon can boost a machine across a stamp boundary.
      const extra = { ...beacon, id: bp.entities.length + 1, tx: edge.tx, ty: edge.ty };
      expect(new ThroughputValidationRule().validate({ ...bp, entities: [...bp.entities, extra] }, catalog))
        .toContainEqual(expect.objectContaining({ code: 'THROUGHPUT_BEACON_COVERAGE', entityIds: [edge.id] }));
    }
    console.log(`processing-unit (${label})`, `${bp.width} × ${bp.height}`, metrics.area, metrics.machineDensity,
      metrics.entityCount, bp.entities.length - firstAdded + 1, `${ms.toFixed(0)} ms`);
    console.log(factoryMap(bp, ascii));
    expect((await engine.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);
  }, 120_000);

  it('reports the compact budget on an oversized intent before building stamps', async () => {
    await expect(engine.run(intentFor('iron-plate', 20_000), catalog)).rejects.toMatchObject({
      trace: { issues: [expect.objectContaining({ code: 'COMPACT_ROUTING_BUDGET', severity: 'error' })] },
      layouts: []
    });
  });
});
