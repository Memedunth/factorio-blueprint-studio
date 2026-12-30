import { getRotatedSize, VanillaCatalog } from '@fbs/data';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { SchematicSkin, SiteMapRenderer, terrainLevel, terrainTilePx } from '@fbs/renderer';
import type { MapTerrain } from '@fbs/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const catalog = new VanillaCatalog();
const blueprint: SpatialBlueprintIR = {
  id: 'smelter', label: 'Smelter', width: 4, height: 2, inputs: [], outputs: [],
  entities: [{ id: 1, prototypeId: 'steel-furnace', tx: 0, ty: 0, dir: 'N' }, { id: 2, prototypeId: 'steel-furnace', tx: 2, ty: 0, dir: 'N' }]
};
/** A context that does not care what is drawn: it remembers only the terrain images. */
const drawn: unknown[][] = [];
const context = new Proxy({} as Record<string, unknown>, {
  get: (target, name) => name in target ? target[name as string] : name === 'measureText' ? () => ({ width: 40 })
    : (...args: unknown[]) => void (name === 'drawImage' && drawn.push(args)),
  set: (target, name, value) => Reflect.set(target, name, value)
});
let canvas: EventTarget & { style: { cursor: string } };
let frames: Array<() => void> = [];
const paint = () => {
  for (const frame of frames.splice(0)) frame();
};

beforeEach(() => {
  drawn.length = 0;
  frames = [];
  canvas = Object.assign(new EventTarget(), {
    style: { cssText: '', cursor: '' }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    getContext: () => context, setAttribute: vi.fn(), setPointerCapture: vi.fn(), remove: vi.fn()
  });
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { devicePixelRatio: 1 }));
  vi.stubGlobal('requestAnimationFrame', (frame: () => void) => frames.push(frame));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

const pointer = (type: string, clientX: number, clientY: number) => canvas.dispatchEvent(Object.assign(new Event(type), { button: 0, pointerId: 1, clientX, clientY }));

function open() {
  const events = { onSelect: vi.fn(), onDrag: vi.fn(), onHover: vi.fn(), onCamera: vi.fn() };
  const renderer = new SiteMapRenderer({
    resolveEntity: (id, dir) => {
      const prototype = catalog.getEntity(id);
      return { ...getRotatedSize(prototype, dir), category: prototype.category };
    },
    createSkin: () => new SchematicSkin(), label: 'Map', ...events
  });
  renderer.mount({ appendChild: vi.fn() } as unknown as HTMLElement);
  renderer.setCamera({ x: 0, y: 0, scale: 10 });
  return { renderer, ...events };
}

describe('site map canvas', () => {
  it('drags a movable blueprint and leaves the camera, but drags the map elsewhere', () => {
    const { renderer, onSelect, onDrag } = open();
    renderer.setLayers([
      { id: 'base', blueprint, x: 20, y: 0, movable: false }, { id: 'piece', blueprint, x: 0, y: 0, movable: true, frame: 'selected' }
    ]);
    paint();
    // The middle of the canvas (400, 300) is tile (0, 0); the scale is 10 pixels per tile.
    pointer('pointerdown', 410, 310);
    pointer('pointermove', 412, 310);
    expect(onDrag).not.toHaveBeenCalled();
    pointer('pointermove', 460, 290);
    pointer('lostpointercapture', 460, 290);
    expect(onSelect).toHaveBeenCalledWith('piece', expect.anything());
    expect(onDrag).toHaveBeenLastCalledWith('piece', 5, -2);
    expect(renderer.camera).toEqual({ x: 0, y: 0, scale: 10 });

    // A pinned base moves together with the map, not separately.
    onSelect.mockClear();
    onDrag.mockClear();
    pointer('pointerdown', 610, 310);
    pointer('pointermove', 510, 310);
    pointer('lostpointercapture', 510, 310);
    expect(onDrag).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(renderer.camera).toEqual({ x: 10, y: 0, scale: 10 });
    pointer('pointerdown', 100, 100);
    pointer('lostpointercapture', 100, 100);
    expect(onSelect).toHaveBeenCalledWith(null, expect.anything());
  });

  it('keeps the tile under the cursor when zooming', () => {
    const { renderer, onHover } = open();
    canvas.dispatchEvent(Object.assign(new Event('wheel', { cancelable: true }), { clientX: 600, clientY: 400, deltaY: -500, deltaMode: 0 }));
    expect(renderer.camera.scale).toBeGreaterThan(10);
    pointer('pointermove', 600.01, 400.01);
    expect(onHover).toHaveBeenLastCalledWith({ x: 20, y: 10 });
  });

  it('asks for terrain of the level that matches the zoom and shows a coarse picture meanwhile', () => {
    const { renderer } = open();
    const asked: string[] = [];
    const terrain: MapTerrain = {
      image: (level, cx, cy) => {
        asked.push(`${level}:${cx}:${cy}`);
        return level === 2 ? { level } as unknown as ImageBitmap : undefined;
      }
    };
    renderer.setTerrain(terrain);
    paint();
    expect(terrainLevel(10)).toBe(0);
    expect(asked).toContain('0:-1:-1');
    expect(asked).toContain('2:-1:-1');
    // A quarter of a coarser image in place of each detailed one.
    expect(drawn.every(([, , , w, h]) => w === terrainTilePx / 4 && h === terrainTilePx / 4)).toBe(true);
    expect(terrainLevel(0.25)).toBe(2);
  });

  it('survives being destroyed and mounted again', () => {
    const { renderer } = open();
    renderer.destroy();
    paint();
    expect(() => renderer.refresh()).not.toThrow();
    renderer.mount({ appendChild: vi.fn() } as unknown as HTMLElement);
    renderer.setLayers([{ id: 'piece', blueprint, x: 0, y: 0, movable: true }]);
    expect(paint).not.toThrow();
  });
});
