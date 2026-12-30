import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import { BlueprintCodec, getEntityFootprint, RED_CIRCUIT_CONNECTOR } from '@fbs/engine';
import type { FactorioBlueprintDTO, FactorioEntityDTO } from '@fbs/engine';
import type { EntityPrototype } from '@fbs/ir';
import { fixtureSets } from '../../tools/fixture-gen/src/fixtures.js';
import type { FixtureSetId, FixtureTruth } from '../../tools/fixture-gen/src/fixtures.js';

/**
 * Factorio 2.1.25 reference blueprints captured with `npm run fixtures:gen` (`tools/fixture-gen`).
 * The game placed the entities itself, made a blueprint (`create_blueprint` → `export_stack`) and wrote next to it the
 * truth about every entity. The test checks `BlueprintCodec` and the centre formula `x = tx + width / 2` against it,
 * and the snapshot pins the blueprint fields that the codec does not understand yet.
 */
const codec = new BlueprintCodec();
const catalog = new VanillaCatalog();
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const load = (id: FixtureSetId) => ({
  dto: codec.decode(fixture(`${id}.txt`).trim()),
  truth: JSON.parse(fixture(`${id}.json`)) as FixtureTruth
});
const knownEntity = (name: string): EntityPrototype | undefined => {
  try {
    return catalog.getEntity(name);
  } catch {
    return undefined;
  }
};

/** Fields described by the codec's `FactorioEntityDTO` / `FactorioBlueprintDTO`. */
const codecEntityFields = new Set<string>([
  'entity_number', 'name', 'position', 'direction', 'recipe', 'recipe_quality', 'type', 'input_priority', 'output_priority',
  'filter', 'control_behavior', 'items', 'request_filters', 'bar', 'station', 'orientation', 'inventory',
  'quality', 'enable_logistics_while_moving'
] satisfies Array<keyof FactorioEntityDTO>);
const codecBlueprintFields = new Set<string>([
  'item', 'icons', 'label', 'description', 'snap-to-grid', 'absolute-snapping', 'position-relative-to-grid', 'entities', 'version', 'wires',
  'schedules', 'stock_connections'
] satisfies Array<keyof FactorioBlueprintDTO['blueprint']>);

/** Merge of two structures: record keys are united, array elements merged, different types joined with `|`. */
function mergeShapes(a: unknown, b: unknown): unknown {
  if (a === undefined) return b;
  if (Array.isArray(a) && Array.isArray(b)) return [mergeShapes(a[0], b[0])];
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    return Object.fromEntries(keys.map((key) =>
      [key, mergeShapes((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]) ?? (a as Record<string, unknown>)[key]]));
  }
  return a === b || b === undefined ? a : [...new Set(`${String(a)} | ${String(b)}`.split(' | '))].sort().join(' | ');
}

/** Structure of a value without the values: records are keys, arrays a merge of elements, the rest a type. */
function shape(value: unknown): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) return [value.map(shape).reduce(mergeShapes, undefined)];
  if (typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, shape((value as Record<string, unknown>)[key])]));
  }
  return typeof value;
}

const isRollingStock = (type: string) => type === 'locomotive' || type.endsWith('-wagon');

/** JSON with keys in alphabetical order: compares content, not field order. */
function canonicalJson(value: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, sort((item as Record<string, unknown>)[key])]));
    }
    return item;
  };
  return JSON.stringify(sort(value));
}

const cardinalCodes = { N: 0, E: 4, S: 8, W: 12 } as const;

describe.each(fixtureSets)('%s fixture', (id) => {
  const { dto, truth } = load(id);
  const entities = dto.blueprint.entities;

  it('was taken from Factorio 2.1.25 and keeps every entity the game put into the blueprint', () => {
    expect(truth.factorioVersion).toBe('2.1.25');
    expect(dto.blueprint.item).toBe('blueprint');
    expect(dto.blueprint.label).toBe(`fbs-stage12-${id}`);
    expect(entities.map(({ entity_number: number, name }) => [number, name]))
      .toEqual(truth.entities.map(({ entityNumber, name }) => [entityNumber, name]));
  });

  it('decodes centers, directions and orientations exactly as the game reports them', () => {
    entities.forEach((entity, index) => {
      const game = truth.entities[index]!;
      expect(entity.position, `#${entity.entity_number} ${entity.name}`).toEqual(game.blueprintPosition);
      expect({ x: game.blueprintPosition.x + truth.blueprintOffset.x, y: game.blueprintPosition.y + truth.blueprintOffset.y })
        .toEqual(game.position);
      if (isRollingStock(game.type)) {
        // Rolling stock is written as an orientation, without a direction.
        expect(entity.direction).toBeUndefined();
        expect((entity as { orientation?: number }).orientation).toBe(game.orientation);
      } else {
        expect(entity.direction ?? 0, `#${entity.entity_number} ${entity.name}`).toBe(game.direction);
      }
    });
  });

  it('puts every grid entity on whole tiles by x = tx + width / 2 with the game footprint', () => {
    for (const game of truth.entities.filter(({ type }) => !isRollingStock(type))) {
      const tx = game.blueprintPosition.x - game.tileWidth / 2;
      const ty = game.blueprintPosition.y - game.tileHeight / 2;
      expect(Number.isInteger(tx) && Number.isInteger(ty), `${game.name} at ${JSON.stringify(game.position)}`).toBe(true);
    }
  });

  it('matches catalog footprints and codec import for entities the catalog knows', () => {
    const known = entities.filter(({ name }) => knownEntity(name));
    const spatial = codec.fromDto(dto, catalog);
    for (const rail of spatial.rails ?? []) {
      const game = truth.entities.find(({ entityNumber }) => entityNumber === rail.id)!;
      const footprint = catalog.getRailway(rail.prototypeId)!.footprints![rail.direction]!;
      expect(footprint).toEqual({ width: game.tileWidth, height: game.tileHeight });
      expect(rail.direction).toBe(game.direction);
      expect({ x: rail.tx + footprint.width / 2, y: rail.ty + footprint.height / 2 }).toEqual(game.blueprintPosition);
    }
    spatial.entities.forEach((placed, index) => {
      const game = truth.entities.find(({ entityNumber }) => entityNumber === known[index]!.entity_number)!;
      const footprint = getEntityFootprint(catalog.getEntity(placed.prototypeId), placed.dir);
      expect(footprint, game.name).toEqual({ width: game.tileWidth, height: game.tileHeight });
      expect({ x: placed.tx + footprint.width / 2, y: placed.ty + footprint.height / 2 }).toEqual(game.blueprintPosition);
      expect(BlueprintCodec.directionFromFactorio(game.direction)).toBe(placed.dir);
    });
    const reencoded = codec.toDto(spatial, catalog).blueprint.entities;
    expect(reencoded.map(({ name, position, direction }) => ({ name, position, direction: direction ?? 0 })))
      .toEqual(entities.map(({ name, position, direction }) => ({ name, position, direction: direction ?? 0 })));
  });

  it('gives the same JSON after decode → fromDto → encode → decode, including every entity and blueprint field', () => {
    const again = codec.decode(codec.encode(codec.fromDto(dto, catalog), catalog));
    expect(canonicalJson(again)).toBe(canonicalJson(dto));
    expect(again.blueprint.icons).toEqual(dto.blueprint.icons);
    expect(again.blueprint.icons?.length).toBeGreaterThan(0);
    for (const entity of entities.filter(({ request_filters: requests }) => requests)) {
      expect(again.blueprint.entities.find(({ entity_number: number }) => number === entity.entity_number)!.request_filters,
        `#${entity.entity_number} ${entity.name}`).toEqual(entity.request_filters);
    }
  });
});

describe('fields the codec does not understand yet', () => {
  it('matches the snapshot of unknown and round-trip-lost fields', () => {
    const report = Object.fromEntries(fixtureSets.map((id) => {
      const { dto } = load(id);
      const { blueprint } = dto;
      const reencoded = new Map(codec.toDto(codec.fromDto(dto, catalog), catalog)
        .blueprint.entities.map(entity => [entity.entity_number, entity]));
      const byName: Record<string, { unknownFields?: unknown; lostOnRoundTrip?: string[]; notInCatalog?: true; directions?: number[] }> = {};
      const unknownByName: Record<string, object[]> = {};
      for (const entity of blueprint.entities) {
        const entry = byName[entity.name] ??= {};
        const unknown = Object.fromEntries(Object.entries(entity).filter(([key]) => !codecEntityFields.has(key)));
        if (Object.keys(unknown).length) (unknownByName[entity.name] ??= []).push(unknown);
        const again = reencoded.get(entity.entity_number);
        if (!again) entry.notInCatalog = true;
        else {
          const lost = Object.keys(entity).filter((key) => !(key in again));
          if (lost.length) entry.lostOnRoundTrip = [...new Set([...(entry.lostOnRoundTrip ?? []), ...lost])].sort();
        }
        const direction = entity.direction ?? 0;
        // Ordinary buildings have only N, E, S, W. Rails and signals keep a separate scale.
        if (catalog.getRailway(entity.name)) continue;
        let misread = false;
        try {
          misread = cardinalCodes[BlueprintCodec.directionFromFactorio(entity.direction)] !== direction;
        } catch {
          // A refusal is the right answer to a direction that the spatial IR does not describe.
        }
        if (misread) entry.directions = [...new Set([...(entry.directions ?? []), direction])].sort((a, b) => a - b);
      }
      for (const [name, list] of Object.entries(unknownByName)) byName[name]!.unknownFields = (shape(list) as unknown[])[0];
      const extra = Object.fromEntries(Object.entries(blueprint).filter(([key]) => !codecBlueprintFields.has(key)));
      return [id, { blueprintFields: shape(extra), entities: byName }];
    }));
    expect(report).toMatchSnapshot();
  });
});

describe('Factorio 2.0 directions in the codec', () => {
  it('round-trips both signal types in all sixteen directions from the 2.1.25 game fixture', () => {
    const dto = codec.decode(fixture('signals.txt').trim());
    const bp = codec.fromDto(dto, catalog);
    for (const prototypeId of ['rail-signal', 'rail-chain-signal']) {
      const directions = bp.rails!.filter(rail => rail.prototypeId === prototypeId).map(rail => rail.direction);
      expect([...new Set(directions)].sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, i) => i));
    }
    expect(codec.decode(codec.encode(bp, catalog))).toEqual(dto);
  });

  it('remaps rolling stock connections, schedule assignments and signal wires together for sparse IDs', () => {
    const { dto } = load('train');
    const bp = codec.fromDto(dto, catalog);
    const sparse = (n: number) => n * 100;
    const signals = bp.rails!.filter(rail => catalog.getRailway(rail.prototypeId)?.kind === 'signal');
    const [a, b] = [signals[0]!.id, signals[1]!.id];
    const red = RED_CIRCUIT_CONNECTOR;
    const again = codec.toDto({
      ...bp,
      entities: bp.entities.map(e => ({ ...e, id: sparse(e.id) })),
      rails: bp.rails!.map(e => ({ ...e, id: sparse(e.id) })).reverse(),
      rollingStock: bp.rollingStock!.map(e => ({ ...e, id: sparse(e.id) })).reverse(),
      stockConnections: bp.stockConnections!.map(({ stockId, frontId, backId }) => ({
        stockId: sparse(stockId), frontId: frontId && sparse(frontId), backId: backId && sparse(backId)
      })),
      trainSchedules: bp.trainSchedules!.map(s => ({ ...s, locomotiveIds: s.locomotiveIds.map(sparse) })),
      wires: [[sparse(a), red, sparse(b), red]]
    }, catalog);
    expect(again.blueprint).toEqual({ ...dto.blueprint, wires: [[a, red, b, red]] });
  });

  it('rejects schedule extensions it cannot retain', () => {
    const { dto } = load('train');
    const schedule = dto.blueprint.schedules![0]!.schedule;
    Object.assign(schedule, { interrupts: [] });
    expect(() => codec.fromDto(dto, catalog)).toThrow(/interrupts/);
    const other = load('train').dto;
    Object.assign(other.blueprint.schedules![0]!.schedule.records[0]!.wait_conditions![0]!, { condition: {} });
    expect(() => codec.fromDto(other, catalog)).toThrow(/condition/);
  });

  it('reads 0, 4, 8, 12 as N, E, S, W and refuses 2, 6, 10, 14 of the rail fixtures instead of reading them as N', () => {
    expect([0, 4, 8, 12, undefined].map((direction) => BlueprintCodec.directionFromFactorio(direction))).toEqual(['N', 'E', 'S', 'W', 'N']);
    const diagonal = [...new Set(load('rails').dto.blueprint.entities.map(({ direction }) => direction ?? 0))]
      .filter((direction) => direction % 4 !== 0).sort((a, b) => a - b);
    expect(diagonal).toEqual([2, 6, 10, 14]);
    for (const direction of diagonal) {
      expect(() => BlueprintCodec.directionFromFactorio(direction)).toThrow(`Factorio direction ${direction} is not N, E, S or W`);
    }
  });

  it('refuses to import a catalog entity with a non-cardinal direction', () => {
    const { dto } = load('mining');
    const [drill] = dto.blueprint.entities.filter(({ name }) => name === 'electric-mining-drill');
    const blueprint = { ...dto.blueprint, entities: [{ ...drill!, direction: 2 }] };
    expect(() => codec.fromDto({ blueprint }, catalog)).toThrow(`Entity #${drill!.entity_number} electric-mining-drill: Factorio direction 2`);
  });
});

describe('Factorio 2.0 facts from the fixtures', () => {
  it('normalizes rail directions: 4 for straight and half-diagonal rails, 8 for curves', () => {
    const { truth } = load('rails');
    const accepted = (name: string) => [...new Set(truth.railPlacement!.filter((entry) => entry.name === name && entry.placed)
      .map(({ actualDirection }) => actualDirection!))].sort((a, b) => a - b);
    expect(truth.railPlacement!.every(({ placed }) => placed)).toBe(true);
    expect(accepted('straight-rail')).toEqual([0, 2, 4, 6]);
    expect(accepted('half-diagonal-rail')).toEqual([0, 2, 4, 6]);
    expect(accepted('curved-rail-a')).toEqual([0, 2, 4, 6, 8, 10, 12, 14]);
    expect(accepted('curved-rail-b')).toEqual([0, 2, 4, 6, 8, 10, 12, 14]);
  });

  it('gives rails a game-defined tile size that the dump collision box does not describe', () => {
    const { truth } = load('rails');
    const size = (name: string) => {
      const entity = truth.entities.find((candidate) => candidate.name === name)!;
      return [entity.prototypeTileWidth, entity.prototypeTileHeight];
    };
    expect(size('straight-rail')).toEqual([2, 2]);
    expect(size('half-diagonal-rail')).toEqual([2, 2]);
    expect(size('curved-rail-a')).toEqual([2, 4]);
    expect(size('curved-rail-b')).toEqual([2, 2]);
    // A diagonal straight rail takes 4×4, and rail centres lie on odd coordinates of a 2×2 grid.
    const diagonal = truth.entities.find(({ name, direction }) => name === 'straight-rail' && direction === 2)!;
    expect([diagonal.tileWidth, diagonal.tileHeight]).toEqual([4, 4]);
    for (const id of ['straight-rail', 'half-diagonal-rail', 'curved-rail-a', 'curved-rail-b']) {
      expect(vanillaDataset.railway.find((entity) => entity.id === id)!.width, id).toBeUndefined();
    }
  });

  it('matches catalog tile sizes of rolling stock, stops and signals', () => {
    const { truth } = load('train');
    for (const game of truth.entities.filter(({ name }) => name !== 'straight-rail')) {
      const data = vanillaDataset.railway.find(({ id }) => id === game.name)!;
      expect([data.width, data.height], game.name).toEqual([game.prototypeTileWidth, game.prototypeTileHeight]);
    }
  });

  it('stores the train as orientations, stock connections and a schedule bound to the locomotive', () => {
    const { dto } = load('train');
    const blueprint = dto.blueprint as FactorioBlueprintDTO['blueprint'] & Record<string, unknown>;
    const number = (name: string) => blueprint.entities.find((entity) => entity.name === name)!.entity_number;
    const [locomotive, cargo, fluid] = [number('locomotive'), number('cargo-wagon'), number('fluid-wagon')];
    expect(blueprint.stock_connections).toEqual([
      { stock: locomotive, back: cargo }, { stock: cargo, front: locomotive, back: fluid }, { stock: fluid, front: cargo }
    ]);
    expect(blueprint.schedules).toEqual([{
      locomotives: [locomotive],
      schedule: {
        records: [
          { station: 'FBS Stop', wait_conditions: [
            { type: 'time', compare_type: 'and', ticks: 300 }, { type: 'inactivity', compare_type: 'or', ticks: 120 }
          ] },
          { station: 'FBS Stop', wait_conditions: [{ type: 'full', compare_type: 'and' }] }
        ]
      }
    }]);
    expect(blueprint.entities.find((entity) => entity.name === 'train-stop')).toMatchObject({ station: 'FBS Stop', direction: 4 });
  });

  it('stores logistic requests as sections and the storage filter as a zero request', () => {
    const { dto } = load('robots');
    const entity = (name: string) => dto.blueprint.entities.find((candidate) => candidate.name === name) as unknown as Record<string, unknown>;
    expect(entity('requester-chest').request_filters).toEqual({
      sections: [
        { index: 1 },
        { index: 2, filters: [
          { index: 1, name: 'iron-plate', quality: 'normal', comparator: '=', count: 100 },
          { index: 2, name: 'copper-plate', quality: 'normal', comparator: '=', count: 50 }
        ] },
        { index: 3, filters: [{ index: 1, name: 'electronic-circuit', quality: 'normal', comparator: '=', count: 200 }], group: 'fbs-group' }
      ],
      request_from_buffers: true
    });
    expect(entity('storage-chest').request_filters).toEqual({
      sections: [{ index: 1, filters: [{ index: 1, name: 'iron-plate', quality: 'normal', comparator: '=', count: 0, import_from: 'nauvis' }] }]
    });
    expect(entity('passive-provider-chest').request_filters).toBeUndefined();
    expect(entity('passive-provider-chest').bar).toBe(1);
  });

  it('writes the same game version as a real 2.1.25 export', () => {
    expect(load('energy').dto.blueprint.version).toBe(562954250027018);
    expect(codec.toDto({ id: 'x', label: 'x', width: 0, height: 0, inputs: [], outputs: [], entities: [] }, catalog).blueprint.version)
      .toBe(load('energy').dto.blueprint.version);
  });
});
