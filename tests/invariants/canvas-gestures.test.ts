import type { SpatialBlueprintIR } from '@fbs/ir';
import { cameraKey, Canvas2DRenderer, SchematicSkin, SiteMapRenderer, zoomStep } from '@fbs/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const blueprint: SpatialBlueprintIR = {
  id: 'furnaces', label: 'Furnaces', width: 20, height: 15, inputs: [], outputs: [],
  entities: [{ id: 1, prototypeId: 'steel-furnace', tx: 0, ty: 0, dir: 'N' }, { id: 2, prototypeId: 'steel-furnace', tx: 18, ty: 13, dir: 'N' }]
};
const resolve = () => ({ width: 2, height: 2, category: 'furnace' as const });
let canvas: EventTarget & { style: { cursor: string }; tabIndex?: number; setAttribute: ReturnType<typeof vi.fn> };
let page: EventTarget;
let view = { x: 0, y: 0, scale: 1 };

beforeEach(() => {
  const context = new Proxy({} as Record<string, unknown>, {
    get: (target, name) => name in target ? target[name as string] : name === 'measureText' ? () => ({ width: 40 })
      : name === 'translate' ? (x: number, y: number) => void (view = { ...view, x, y })
        : name === 'scale' ? (scale: number) => void (view = { ...view, scale }) : () => undefined,
    set: (target, name, value) => Reflect.set(target, name, value)
  });
  // The canvas is not in the corner of the window: coordinates must be counted from the canvas.
  canvas = Object.assign(new EventTarget(), {
    style: { cssText: '', cursor: '' }, getBoundingClientRect: () => ({ left: 10, top: 20, width: 800, height: 600 }),
    getContext: () => context, setAttribute: vi.fn(), setPointerCapture: vi.fn(), remove: vi.fn()
  });
  page = new EventTarget();
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal('window', Object.assign(page, { devicePixelRatio: 1 }));
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

const send = (type: string, values: object) => canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), values));
/** Coordinates are inside the canvas. */
const point = (pointerType: string) => (type: string, pointerId: number, x: number, y: number) =>
  send(type, { pointerType, button: type === 'pointerdown' ? 0 : -1, pointerId, clientX: x + 10, clientY: y + 20 });
const touch = point('touch');
const mouse = point('mouse');
/** As browsers do: the finger leaves the canvas right after it is lifted. */
const lift = (pointerId: number, x: number, y: number) => {
  for (const type of ['pointerup', 'lostpointercapture', 'pointerleave']) touch(type, pointerId, x, y);
};
const press = (key: string, more = {}) => send('keydown', { key, ctrlKey: false, metaKey: false, altKey: false, ...more });

function openDrawing() {
  const onHover = vi.fn();
  const renderer = new Canvas2DRenderer(resolve, {}, { onHover });
  renderer.mount({ appendChild: vi.fn() } as unknown as HTMLElement);
  renderer.render(blueprint, []);
  onHover.mockClear();
  const tileAt = (x: number, y: number) => [(x - view.x) / view.scale, (y - view.y) / view.scale] as const;
  const screenOf = (tx: number, ty: number) => [view.x + tx * view.scale, view.y + ty * view.scale] as const;
  return { renderer, onHover, tileAt, screenOf };
}

function openMap() {
  // Frames are not needed: the map's camera is public.
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  const events = { onSelect: vi.fn(), onDrag: vi.fn(), onDragEnd: vi.fn(), onHover: vi.fn(), onCamera: vi.fn() };
  const renderer = new SiteMapRenderer({ resolveEntity: resolve, createSkin: () => new SchematicSkin(), label: 'Map', ...events });
  renderer.mount({ appendChild: vi.fn() } as unknown as HTMLElement);
  renderer.setCamera({ x: 0, y: 0, scale: 10 });
  // Screen (400…600, 300…450).
  renderer.setLayers([{ id: 'piece', blueprint, x: 0, y: 0, movable: true }]);
  const tileAt = (x: number, y: number) => {
    const camera = renderer.camera;
    return [camera.x + (x - 400) / camera.scale, camera.y + (y - 300) / camera.scale] as const;
  };
  return { renderer, ...events, tileAt };
}

const closeTo = (actual: readonly number[], expected: readonly number[]) => actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, 6));

describe('two fingers', () => {
  it.each([['drawing', () => {
    const { tileAt } = openDrawing();
    return { tileAt, scale: () => view.scale };
  }], ['map', () => {
    const { tileAt, renderer } = openMap();
    return { tileAt, scale: () => renderer.camera.scale };
  }]])('zoom the %s around the point between them, and the one that stays goes on without a jump', (_, open) => {
    const { tileAt, scale } = open();
    const before = scale();
    const under = [tileAt(200, 200), tileAt(300, 200)];
    touch('pointerdown', 1, 200, 200);
    touch('pointerdown', 2, 300, 200);
    touch('pointermove', 1, 150, 230);
    touch('pointermove', 2, 350, 230);
    expect(scale()).toBeCloseTo(before * 2, 6);
    // Each finger still holds the tile it was put on.
    closeTo(tileAt(150, 230), under[0]!);
    closeTo(tileAt(350, 230), under[1]!);

    lift(1, 150, 230);
    closeTo(tileAt(350, 230), under[1]!);
    touch('pointermove', 2, 351, 231);
    touch('pointermove', 2, 400, 260);
    expect(scale()).toBeCloseTo(before * 2, 6);
    closeTo(tileAt(400, 260), under[1]!);

    // The finger comes back: again a pinch, from where both are now.
    const again = tileAt(200, 260);
    touch('pointerdown', 3, 200, 260);
    closeTo(tileAt(200, 260), again);
    touch('pointermove', 3, 300, 260);
    expect(scale()).toBeCloseTo(before, 6);
    lift(2, 400, 260);
    lift(3, 300, 260);
    const rest = tileAt(0, 0);
    touch('pointermove', 3, 500, 500);
    closeTo(tileAt(0, 0), rest);
  });

  it('ignores a third finger and a mouse beside a finger', () => {
    const { tileAt } = openDrawing();
    const corner = tileAt(0, 0);
    touch('pointerdown', 1, 200, 200);
    mouse('pointerdown', 9, 500, 500);
    mouse('pointermove', 9, 600, 500);
    touch('pointerdown', 2, 300, 200);
    touch('pointerdown', 3, 600, 400);
    touch('pointermove', 3, 100, 100);
    lift(3, 100, 100);
    closeTo(tileAt(0, 0), corner);
  });

  it('select and move nothing on the map, and take back a drag that had begun', () => {
    const { renderer, onSelect, onDrag, onDragEnd } = openMap();
    touch('pointerdown', 1, 410, 310);
    touch('pointerdown', 2, 500, 400);
    touch('pointermove', 2, 540, 440);
    lift(1, 410, 310);
    lift(2, 540, 440);
    for (const event of [onSelect, onDrag, onDragEnd]) expect(event).not.toHaveBeenCalled();

    renderer.setCamera({ x: 0, y: 0, scale: 10 });
    touch('pointerdown', 1, 410, 310);
    touch('pointermove', 1, 440, 310);
    expect(onDrag).toHaveBeenLastCalledWith('piece', 3, 0);
    touch('pointerdown', 2, 500, 400);
    expect(onDragEnd.mock.calls).toEqual([['piece', true]]);
    touch('pointermove', 1, 400, 300);
    lift(2, 500, 400);
    touch('pointermove', 1, 380, 300);
    lift(1, 380, 300);
    expect(onDrag).toHaveBeenCalledOnce();
    expect(onDragEnd).toHaveBeenCalledOnce();
  });
});

describe('a tap', () => {
  it('opens the building of the drawing and a tap elsewhere closes it', () => {
    const { onHover, screenOf } = openDrawing();
    const [x, y] = screenOf(1, 1);
    touch('pointerdown', 1, x, y);
    // A finger trembles.
    touch('pointermove', 1, x + 3, y - 2);
    lift(1, x + 3, y - 2);
    expect(onHover).toHaveBeenCalledOnce();
    expect(onHover.mock.lastCall![0]).toMatchObject({ entity: { id: 1 } });
    closeTo(screenOf(1, 1), [x, y]);

    const [emptyX, emptyY] = screenOf(10, 7);
    touch('pointerdown', 2, emptyX, emptyY);
    lift(2, emptyX, emptyY);
    expect(onHover).toHaveBeenLastCalledWith(null);

    touch('pointerdown', 3, x, y);
    lift(3, x, y);
    expect(onHover.mock.lastCall![0]).toMatchObject({ entity: { id: 1 } });
    page.dispatchEvent(new Event('pointerdown'));
    expect(onHover).toHaveBeenLastCalledWith(null);
  });

  it('is not a drag, a pinch or a finger the system took away', () => {
    const { onHover, screenOf } = openDrawing();
    const [x, y] = screenOf(1, 1);
    touch('pointerdown', 1, x, y);
    touch('pointermove', 1, x + 30, y);
    touch('pointermove', 1, x, y);
    lift(1, x, y);
    touch('pointerdown', 2, x, y);
    touch('pointerdown', 3, x + 100, y);
    lift(3, x + 100, y);
    lift(2, x, y);
    touch('pointerdown', 4, x, y);
    touch('pointercancel', 4, x, y);
    touch('lostpointercapture', 4, x, y);
    expect(onHover).not.toHaveBeenCalled();
  });

  it('is closed by a drag that starts after it', () => {
    const { onHover, screenOf } = openDrawing();
    const [x, y] = screenOf(1, 1);
    touch('pointerdown', 1, x, y);
    lift(1, x, y);
    touch('pointerdown', 1, x, y);
    expect(onHover).toHaveBeenCalledOnce();
    touch('pointermove', 1, x + 30, y);
    expect(onHover).toHaveBeenLastCalledWith(null);
    // The view follows from where the tap ended, without a leap.
    closeTo(screenOf(1, 1), [x, y]);
    touch('pointermove', 1, x + 35, y);
    closeTo(screenOf(1, 1), [x + 5, y]);
  });

  it('selects a block of the map and tells the tile under it', () => {
    const { onSelect, onHover, onDragEnd, renderer } = openMap();
    touch('pointerdown', 1, 415, 325);
    expect(onSelect).not.toHaveBeenCalled();
    lift(1, 415, 325);
    expect(onSelect.mock.calls).toEqual([['piece', { x: 1, y: 2 }]]);
    expect(onHover).toHaveBeenLastCalledWith({ x: 1, y: 2 });
    touch('pointerdown', 1, 100, 100);
    lift(1, 100, 100);
    expect(onSelect).toHaveBeenLastCalledWith(null, { x: -30, y: -20 });
    expect(onDragEnd).not.toHaveBeenCalled();
    expect(renderer.camera).toEqual({ x: 0, y: 0, scale: 10 });
  });
});

it('a mouse still opens the tooltip by hover alone', () => {
  const { onHover, screenOf } = openDrawing();
  const [x, y] = screenOf(1, 1);
  mouse('pointermove', 1, x, y);
  expect(onHover.mock.lastCall![0]).toMatchObject({ entity: { id: 1 } });
  mouse('pointerdown', 1, x, y);
  expect(onHover).toHaveBeenLastCalledWith(null);
  mouse('lostpointercapture', 1, x, y);
  expect(onHover).toHaveBeenLastCalledWith(null);
  mouse('pointermove', 1, x, y);
  mouse('pointerleave', 1, x, y);
  expect(onHover).toHaveBeenLastCalledWith(null);
});

it('a pen opens the tooltip by a tap and by hover, and only a hovering pen closes it on leaving', () => {
  const pen = point('pen');
  const { onHover, screenOf } = openDrawing();
  const [x, y] = screenOf(1, 1);
  for (const type of ['pointerdown', 'lostpointercapture', 'pointerleave']) pen(type, 1, x, y);
  expect(onHover.mock.lastCall![0]).toMatchObject({ entity: { id: 1 } });
  pen('pointermove', 1, x, y);
  pen('pointerleave', 1, x, y);
  expect(onHover).toHaveBeenLastCalledWith(null);
});

it('a tooltip left by a tap closes when the canvas changes its size, as on a turned phone', () => {
  const { onHover, screenOf } = openDrawing();
  const [x, y] = screenOf(1, 1);
  touch('pointerdown', 1, x, y);
  lift(1, x, y);
  // The address bar of a phone browser hides: the canvas is the same.
  page.dispatchEvent(new Event('resize'));
  expect(onHover).toHaveBeenCalledOnce();
  Object.assign(canvas, { getBoundingClientRect: () => ({ left: 10, top: 20, width: 600, height: 800 }) });
  page.dispatchEvent(new Event('resize'));
  expect(onHover).toHaveBeenLastCalledWith(null);
});

it('the drawing moves, zooms and fits from the keyboard, and leaves the other keys to the page', () => {
  const { tileAt } = openDrawing();
  expect(canvas.tabIndex).toBe(0);
  const fitted = view;
  expect(press('ArrowRight')).toBe(false);
  expect(press('ArrowUp')).toBe(false);
  expect([view.x, view.y]).toEqual([fitted.x - 64, fitted.y + 64]);
  const middle = tileAt(400, 300);
  press('+');
  expect(view.scale).toBeCloseTo(fitted.scale * zoomStep);
  closeTo(tileAt(400, 300), middle);
  press('-');
  press('-');
  expect(view.scale).toBeCloseTo(fitted.scale / zoomStep);
  press('0');
  expect(view).toEqual(fitted);
  for (const [key, more] of [['Tab', {}], ['+', { ctrlKey: true }], ['0', { metaKey: true }], ['ArrowLeft', { altKey: true }]] as const) expect(press(key, more)).toBe(true);
  expect(view).toEqual(fitted);
  expect(cameraKey({ key: '=', ctrlKey: false, metaKey: false, altKey: false })).toEqual({ zoom: zoomStep });
});
