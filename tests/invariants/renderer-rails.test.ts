import { getRotatedSize, loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import { getRailBlockedTiles, getRailEnds } from '@fbs/engine';
import type { IGameDataCatalog, PlacedRail, SpatialBlueprintIR } from '@fbs/ir';
import { exportBlueprintPng, railwayColor, SchematicSkin, schematicColor } from '@fbs/renderer';
import type { EntityResolver, PngExportOptions } from '@fbs/renderer';
import { createCanvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { legendEntries } from '../../apps/web/src/components/DrawingLegend';
import { railwayGraphics } from '../../apps/web/src/graphics/railwayGraphics';
import type { KindSuccess } from '../../apps/web/src/kinds/contract';
import { railKind } from '../../apps/web/src/kinds/rail/engine';
import { controlRailRequest } from '../../apps/web/src/kinds/rail/request';

const catalog = new VanillaCatalog();
const resolveEntity: EntityResolver = (id, dir) => {
  const prototype = catalog.getEntity(id);
  return { ...getRotatedSize(prototype, dir), category: prototype.category };
};
/** PNG margin around a blueprint for a schematic without overhangs (`planPngExport`). */
const padding = 16;
const background = [0x14, 0x19, 0x1f];
const ballast = '#5d5448';
const metal = '#c3c1b8';

let pages: SpatialBlueprintIR[] = [];
/** Ramps and elevated rails exist only in this set. */
let spaceAge: IGameDataCatalog;

beforeAll(async () => {
  spaceAge = await loadSpaceAgeCatalog();
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(width: number, height: number) {
      const canvas = createCanvas(width, height);
      return Object.assign(canvas, {
        convertToBlob: () => new Blob([new Uint8Array(canvas.toBuffer('image/png'))], { type: 'image/png' })
      });
    }
  });
  const result = await railKind.run(controlRailRequest(), catalog);
  if (result.kind !== 'success') throw new Error(JSON.stringify(result));
  pages = (result as KindSuccess).pages.map(({ spatial }) => spatial);
}, 120_000);
afterAll(() => vi.unstubAllGlobals());

async function render(blueprint: SpatialBlueprintIR, pixelsPerTile: number, options: Partial<PngExportOptions> = {}) {
  const blob = await exportBlueprintPng({
    drawings: [{ blueprint }], pixelsPerTile, caption: [], resolveEntity, skin: new SchematicSkin(), railway: railwayGraphics, ...options
  });
  const { data, info } = await sharp(Buffer.from(await blob.arrayBuffer())).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  /** Pixel colour at blueprint point `(x, y)` in tiles. */
  const at = (x: number, y: number) => {
    const px = Math.floor(padding + x * pixelsPerTile);
    const py = Math.floor(padding + y * pixelsPerTile);
    return [...data.subarray((py * info.width + px) * 4, (py * info.width + px) * 4 + 3)];
  };
  /** Fraction of a tile's pixels (without its edges, where the grid is) that differ from the background. */
  const coverage = (tx: number, ty: number) => {
    let painted = 0;
    let total = 0;
    for (let y = 2; y < pixelsPerTile - 2; y++) {
      for (let x = 2; x < pixelsPerTile - 2; x++) {
        const i = ((padding + ty * pixelsPerTile + y) * info.width + padding + tx * pixelsPerTile + x) * 4;
        total++;
        if (data[i] !== background[0] || data[i + 1] !== background[1] || data[i + 2] !== background[2]) painted++;
      }
    }
    return painted / total;
  };
  return { at, coverage };
}

function rgb(hex: string): number[] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

function near(actual: number[], colors: readonly string[]): boolean {
  return colors.some((color) => rgb(color).every((channel, i) => Math.abs(channel - actual[i]!) <= 6));
}

/** Track colour: ballast, rail or their mix on the smoothed edge of a rail (track crossings). */
function onTrack(actual: number[]): boolean {
  const [low, high] = [rgb(ballast), rgb(metal)];
  const t = (actual[0]! - low[0]!) / (high[0]! - low[0]!);
  return t >= -0.05 && t <= 1.05 && low.every((channel, i) => Math.abs(channel + t * (high[i]! - channel) - actual[i]!) <= 6);
}

const usedForms = () => {
  const forms = new Map<string, PlacedRail>();
  for (const page of pages) {
    for (const rail of page.rails ?? []) {
      if (railwayGraphics.pieces[rail.prototypeId]?.kind === 'rail') forms.set(`${rail.prototypeId}@${rail.direction}`, rail);
    }
  }
  return forms;
};

describe('railway drawing', () => {
  it('has a centre line for every rail form that ends where the engine puts the rail ends', () => {
    const forms = usedForms();
    // The control network: straights, diagonal straights and both curves in all eight directions.
    expect([...forms.keys()].sort()).toEqual(expect.arrayContaining(['curved-rail-a@0', 'curved-rail-b@14', 'straight-rail@2', 'straight-rail@4']));
    let checked = 0;
    for (const [id, piece] of Object.entries(railwayGraphics.pieces)) {
      if (piece.kind !== 'rail') continue;
      for (const [direction, shape] of Object.entries(piece.directions)) {
        const rail: PlacedRail = { id: 1, prototypeId: id, tx: 10, ty: 20, direction: Number(direction) as PlacedRail['direction'] };
        const [front, back] = getRailEnds(rail, spaceAge);
        const path = shape!.path!;
        expect(path[0], `${id}@${direction}`).toEqual([front.x2 / 2 - rail.tx, front.y2 / 2 - rail.ty]);
        expect(path.at(-1), `${id}@${direction}`).toEqual([back.x2 / 2 - rail.tx, back.y2 / 2 - rail.ty]);
        expect({ width: shape!.width, height: shape!.height }).toEqual(spaceAge.getRailway!(id)!.footprints![rail.direction]);
        checked++;
      }
    }
    // 24 rail shapes of the game: 4 straights, 4 half-diagonals, 8 each of curves A and B; four more ramps and two elevated straights.
    expect(checked).toBe(30);
    for (const key of forms.keys()) {
      const [id, direction] = key.split('@');
      expect(railwayGraphics.pieces[id!]!.directions[Number(direction)]?.path, key).toBeDefined();
    }
  });

  it('covers the footprint tiles of each rail form and direction', async () => {
    const forms = usedForms();
    let drawn = 0;
    for (const [id, piece] of Object.entries(railwayGraphics.pieces)) {
      if (piece.kind !== 'rail') continue;
      for (const [direction, shape] of Object.entries(piece.directions)) {
        const rail: PlacedRail = { id: 1, prototypeId: id, tx: 6, ty: 6, direction: Number(direction) as PlacedRail['direction'] };
        const { coverage } = await render({ id: 'rail', label: 'Rail', width: 24, height: 24, inputs: [], outputs: [], entities: [], rails: [rail] }, 16);
        const label = `${id}@${direction}`;
        for (let dy = 0; dy < shape!.height; dy++) {
          for (let dx = 0; dx < shape!.width; dx++) {
            const tile = { tx: rail.tx + dx, ty: rail.ty + dy };
            // A diagonal straight takes its 4×4 footprint only as a strip along the axis: the footprint corners are not its tiles.
            if (!getRailBlockedTiles(rail, spaceAge).some(({ tx, ty }) => tx === tile.tx && ty === tile.ty)) continue;
            expect(coverage(tile.tx, tile.ty), `${label} tile ${dx},${dy}`).toBeGreaterThan(0.25);
          }
        }
        // Sleepers and ballast lie on most tiles that the rail forbids building on.
        // A span occupies nothing on the ground, so the footprint tiles are taken for it.
        const own = getRailBlockedTiles(rail, spaceAge);
        const blocked = own.length ? own : Array.from({ length: shape!.width * shape!.height }, (_, index) => (
          { tx: rail.tx + index % shape!.width, ty: rail.ty + Math.floor(index / shape!.width) }));
        const touched = blocked.filter(({ tx, ty }) => coverage(tx, ty) > 0);
        expect(touched.length / blocked.length, label).toBeGreaterThanOrEqual(0.9);
        if (forms.has(label)) drawn++;
      }
    }
    expect(drawn).toBe(forms.size);
  }, 60_000);

  it('draws every rail, signal, train stop and rolling stock of every page of the control network', async () => {
    expect(pages.length).toBe(4);
    const stockColors = ['locomotive', 'cargo-wagon', 'fluid-wagon'].map(railwayColor);
    for (const page of pages) {
      const { at } = await render(page, 8);
      for (const rail of page.rails ?? []) {
        const piece = railwayGraphics.pieces[rail.prototypeId]!;
        const shape = piece.directions[rail.direction]!;
        if (piece.kind === 'rail') {
          // Axis points at a quarter, a half and three quarters: at least one does not lie under the wagon edge.
          const path = shape.path!;
          const pixels = [0.25, 0.5, 0.75].map((share) => {
            const position = share * (path.length - 1);
            const [x0, y0] = path[Math.floor(position)]!;
            const [x1, y1] = path[Math.ceil(position)]!;
            const k = position - Math.floor(position);
            return at(rail.tx + x0 + (x1 - x0) * k, rail.ty + y0 + (y1 - y0) * k);
          });
          expect(pixels.some((pixel) => onTrack(pixel) || near(pixel, stockColors)), `${page.id} rail ${rail.id} ${String(pixels)}`).toBe(true);
        } else {
          const pixel = at(rail.tx + shape.width / 2, rail.ty + shape.height / 2);
          expect(near(pixel, [railwayColor(piece.kind)]), `${page.id} ${piece.kind} ${rail.id} ${String(pixel)}`).toBe(true);
        }
      }
      for (const entity of page.entities.filter(({ prototypeId }) => prototypeId === 'train-stop')) {
        const color = schematicColor({ prototypeId: entity.prototypeId, category: catalog.getEntity(entity.prototypeId).category });
        expect(near(at(entity.tx + 0.25, entity.ty + 0.25), [color]), `${page.id} stop ${entity.id}`).toBe(true);
      }
      for (const stock of page.rollingStock ?? []) {
        // A point on the body axis closer to the rear edge, where there are no cab marks or hatches.
        const angle = stock.orientation * 2 * Math.PI;
        const pixel = at(stock.center.x - Math.sin(angle) * 0.6, stock.center.y + Math.cos(angle) * 0.6);
        expect(near(pixel, [railwayColor(railwayGraphics.stock[stock.prototypeId]!.kind)]), `${page.id} ${stock.prototypeId} ${String(pixel)}`).toBe(true);
      }
    }
    expect(pages[0]!.entities.some(({ prototypeId }) => prototypeId === 'train-stop')).toBe(true);
    expect(pages.slice(1).every(({ rollingStock }) => rollingStock?.length)).toBe(true);
  }, 60_000);

  it('tells rail signals from chain signals and shows the tracks on the fitted field', async () => {
    expect(railwayColor('rail-signal')).not.toBe(railwayColor('rail-chain-signal'));
    // 3 pixels per tile is the far view: the 400 × 300 field is fully on screen, the track is drawn as a map.
    const field = pages[0]!;
    const { at } = await render(field, 3);
    const straight = field.rails!.find(({ prototypeId, direction }) => prototypeId === 'straight-rail' && direction === 0)!;
    expect(near(at(straight.tx + 1, straight.ty + 1), [railwayColor('rail')])).toBe(true);
  }, 60_000);

  it('lists rails, signals, train stops and rolling stock in the legend with their counts', () => {
    for (const page of pages) {
      const counts = new Map<string, number>();
      for (const { prototypeId } of [...page.entities, ...page.rails ?? [], ...page.rollingStock ?? []]) {
        counts.set(prototypeId, (counts.get(prototypeId) ?? 0) + 1);
      }
      const legend = new Map(legendEntries(page).map(({ prototypeId, count }) => [prototypeId, count]));
      for (const id of ['straight-rail', 'curved-rail-a', 'curved-rail-b', 'rail-signal', 'rail-chain-signal', 'train-stop', 'locomotive', 'cargo-wagon']) {
        expect(legend.get(id), `${page.id} ${id}`).toBe(counts.get(id));
      }
    }
    expect(legendEntries(pages[0]!).find(({ prototypeId }) => prototypeId === 'straight-rail')!.count).toBeGreaterThan(1000);
    expect(legendEntries(pages[1]!).map(({ prototypeId }) => prototypeId)).toEqual(expect.arrayContaining(['locomotive', 'cargo-wagon']));
  });

  it('draws a rail as its footprint tile without shape data', async () => {
    const blueprint: SpatialBlueprintIR = {
      id: 'bare', label: 'Bare', width: 6, height: 6, inputs: [], outputs: [], entities: [],
      rails: [{ id: 1, prototypeId: 'straight-rail', tx: 2, ty: 2, direction: 0 }]
    };
    const { coverage } = await render(blueprint, 16, { railway: undefined });
    expect(coverage(2, 2)).toBeGreaterThan(0.9);
    expect(coverage(4, 4)).toBe(0);
  });
});

describe('elevated rails', () => {
  it('draws a bridge over the track below it, whatever the order of the rails', async () => {
    const track = (id: number): PlacedRail => ({ id, prototypeId: 'straight-rail', tx: 8, ty: 2 * id, direction: 0 });
    const bridge = (id: number, tx: number): PlacedRail => ({ id, prototypeId: 'elevated-straight-rail', tx, ty: 6, direction: 4 });
    const page = (rails: readonly PlacedRail[]): SpatialBlueprintIR => ({ id: 'bridge', label: 'bridge', width: 18, height: 16, inputs: [], outputs: [], entities: [], rails: [...rails] });
    const ground = Array.from({ length: 7 }, (_, index) => track(index));
    const elevated = Array.from({ length: 7 }, (_, index) => bridge(10 + index, 2 + 2 * index));
    const pictures = [await render(page([...ground, ...elevated]), 16), await render(page([...elevated, ...ground]), 16)];
    // Beside the elevated track, on the deck, where the ground track passes below: the grey of the deck and not the ballast.
    for (const { at } of pictures) for (const x of [4.5, 9, 13.5]) expect(near(at(x, 6.05), ['#8a8f92']), `${x}: ${at(x, 6.05).join()}`).toBe(true);
  });
});
