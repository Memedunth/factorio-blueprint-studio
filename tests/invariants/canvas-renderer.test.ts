import { getRotatedSize, VanillaCatalog } from '@fbs/data';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { Canvas2DRenderer } from '@fbs/renderer';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

it('draws catalog footprints and block diagnostics and restores the fitted camera', () => {
  const fills: Array<[number, number, number, number, string]> = [];
  const strokes: string[] = [];
  const context = {
    fillStyle: '',
    strokeStyle: '',
    setTransform: vi.fn(), translate: vi.fn(), scale: vi.fn(),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => fills.push([x, y, w, h, context.fillStyle])),
    strokeRect: vi.fn(), beginPath: vi.fn(),
    moveTo: vi.fn(), lineTo: vi.fn(), arc: vi.fn(), stroke: vi.fn(() => strokes.push(context.strokeStyle))
  };
  const canvas = Object.assign(new EventTarget(), {
    style: { cssText: '', cursor: '' },
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 400, height: 300 }),
    getContext: () => context,
    setAttribute: vi.fn(), setPointerCapture: vi.fn(), remove: vi.fn()
  });
  const disconnect = vi.fn();
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { devicePixelRatio: 2 }));
  vi.stubGlobal('ResizeObserver', class {
    observe() { /* Size is read during mount. */ }
    disconnect = disconnect;
  });
  const catalog = new VanillaCatalog();
  const renderer = new Canvas2DRenderer((id, dir) => {
    const prototype = catalog.getEntity(id);
    return { ...getRotatedSize(prototype, dir), category: prototype.category };
  });
  const bp: SpatialBlueprintIR = {
    id: 'preview', label: 'Preview', width: 10, height: 8, inputs: [], outputs: [],
    wires: [[14, 1, 15, 1], [14, 2, 15, 2]],
    entities: [
      { id: 1, prototypeId: 'splitter', tx: 0, ty: 0, dir: 'E' },
      { id: 2, prototypeId: 'splitter', tx: 1, ty: 0, dir: 'N' },
      { id: 3, prototypeId: 'steel-furnace', tx: 2, ty: 2, dir: 'N' },
      { id: 4, prototypeId: 'electric-furnace', tx: 4, ty: 2, dir: 'N' },
      { id: 5, prototypeId: 'transport-belt', tx: 4, ty: 5, dir: 'S' },
      { id: 6, prototypeId: 'underground-belt', tx: 0, ty: 7, dir: 'E', undergroundType: 'input' },
      { id: 7, prototypeId: 'underground-belt', tx: 2, ty: 7, dir: 'E', undergroundType: 'output' },
      { id: 8, prototypeId: 'inserter', tx: 4, ty: 7, dir: 'N' },
      { id: 9, prototypeId: 'fast-inserter', tx: 6, ty: 7, dir: 'N' },
      { id: 10, prototypeId: 'long-handed-inserter', tx: 7, ty: 7, dir: 'N' },
      { id: 11, prototypeId: 'chemical-plant', tx: 7, ty: 0, dir: 'N' },
      { id: 12, prototypeId: 'pipe', tx: 9, ty: 3, dir: 'N' },
      { id: 13, prototypeId: 'pipe-to-ground', tx: 9, ty: 4, dir: 'N' },
      { id: 14, prototypeId: 'pump', tx: 8, ty: 6, dir: 'E' },
      { id: 15, prototypeId: 'storage-tank', tx: 0, ty: 3, dir: 'E' },
      { id: 16, prototypeId: 'oil-refinery', tx: 4, ty: 1, dir: 'S' },
      { id: 17, prototypeId: 'beacon', tx: 0, ty: 0, dir: 'N',
        items: [{ id: { name: 'speed-module-3' }, items: { in_inventory: [{ inventory: 1, stack: 0 }] } }] },
      { id: 18, prototypeId: 'assembling-machine-3', tx: 7, ty: 1, dir: 'N',
        items: [{ id: { name: 'productivity-module-3' }, items: { in_inventory: [{ inventory: 4, stack: 0 }] } }] },
      { id: 19, prototypeId: 'bulk-inserter', tx: 8, ty: 7, dir: 'N' }
    ]
  };
  const dispatch = (type: string, values: object) =>
    canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), values));

  renderer.mount({ appendChild: vi.fn() } as unknown as HTMLElement);
  renderer.render(bp, [
    { blockId: bp.id, code: 'ERR', severity: 'error', message: '', entityIds: [1], tile: { tx: 0, ty: 0 } },
    { blockId: 'elsewhere', code: 'WARN', severity: 'warning', message: '', tile: { tx: 7, ty: 7 } }
  ]);
  expect(context.setTransform).toHaveBeenLastCalledWith(2, 0, 0, 2, 0, 0);
  expect(context.fillRect).toHaveBeenCalledWith(0.05, 0.05, 0.9, 1.9);
  expect(context.fillRect).toHaveBeenCalledWith(1.05, 0.05, 1.9, 0.9);
  expect(context.fillRect).toHaveBeenCalledWith(2.05, 2.05, 1.9, 1.9);
  expect(context.fillRect).toHaveBeenCalledWith(4.05, 2.05, 2.9, 2.9);
  expect(context.fillRect).toHaveBeenCalledWith(4.05, 5.05, 0.9, 0.9);
  expect(fills).toEqual(expect.arrayContaining([
    [0.05, 7.05, 0.9, 0.9, '#b49867'],
    [0.8125, 7.125, 0.125, 0.75, '#20262c'],
    [2.05, 7.05, 0.9, 0.9, '#e5c586'],
    [2.0625, 7.125, 0.125, 0.75, '#20262c'],
    [4.05, 7.05, 0.9, 0.9, '#e0b24e'],
    [6.05, 7.05, 0.9, 0.9, '#619dd9'],
    [7.05, 7.05, 0.9, 0.9, '#d97066'],
    [7.05, 0.05, 2.9, 2.9, '#73a971'],
    [9.05, 3.05, 0.9, 0.9, '#8f9daa'],
    [9.05, 4.05, 0.9, 0.9, '#5e819e'],
    [9.125, 4.8125, 0.75, 0.125, '#20262c'],
    [8.05, 6.05, 1.9, 0.9, '#59bac2'],
    [0.05, 3.05, 2.9, 2.9, '#7f9abd'],
    [4.05, 1.05, 4.9, 4.9, '#bd8b62'],
    [4.05, 2.05, 2.9, 2.9, '#d49e69'],
    [0.05, 0.05, 2.9, 2.9, '#bb8d87'],
    [0.20, 0.20, 0.28, 0.28, '#cde9ff'],
    [7.05, 1.05, 2.9, 2.9, '#a5b16a'],
    [7.20, 1.20, 0.28, 0.28, '#ffe4a0'],
    [8.05, 7.05, 0.9, 0.9, '#88bd56']
  ]));
  expect(strokes).toEqual(expect.arrayContaining(['#ff6269', '#75e68a']));
  expect(context.strokeRect).toHaveBeenCalledWith(0.05, 0.05, 0.9, 1.9);
  expect(context.strokeRect).toHaveBeenCalledWith(0, 0, 1, 1);
  expect(context.strokeRect).not.toHaveBeenCalledWith(7, 7, 1, 1);
  const [fitScale] = context.scale.mock.lastCall!;
  const [fitX, fitY] = context.translate.mock.lastCall!;
  expect([fitX + 5 * fitScale, fitY + 4 * fitScale]).toEqual([200, 150]);

  expect(dispatch('wheel', { clientX: 120, clientY: 105, deltaY: -120, deltaMode: 0 })).toBe(false);
  const [zoomScale] = context.scale.mock.lastCall!;
  const [zoomX, zoomY] = context.translate.mock.lastCall!;
  expect(zoomScale).toBeGreaterThan(fitScale);
  expect((110 - zoomX) / zoomScale).toBeCloseTo((110 - fitX) / fitScale);
  expect((85 - zoomY) / zoomScale).toBeCloseTo((85 - fitY) / fitScale);
  dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 120, clientY: 105 });
  dispatch('pointermove', { pointerId: 1, clientX: 140, clientY: 115 });
  dispatch('lostpointercapture', { pointerId: 1 });
  expect(context.translate).toHaveBeenLastCalledWith(zoomX + 20, zoomY + 10);
  renderer.resetViewport();
  expect(context.translate).toHaveBeenLastCalledWith(fitX, fitY);
  expect(context.scale).toHaveBeenLastCalledWith(fitScale, fitScale);
  renderer.destroy();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(canvas.remove).toHaveBeenCalledOnce();
  expect(dispatch('wheel', { deltaY: 1 })).toBe(true);
});
