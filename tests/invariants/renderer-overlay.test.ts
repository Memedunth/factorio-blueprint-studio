import { getRotatedSize, VanillaCatalog } from '@fbs/data';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { Canvas2DRenderer, laneLoadBand, laneLoadColor } from '@fbs/renderer';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

function harness() {
  const fills: Array<[number, number, number, number, string]> = [];
  const strokes: Array<[number, number, number, number, string]> = [];
  const path: Array<[number, number, number, number]> = [];
  const context = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1,
    setTransform: vi.fn(), translate: vi.fn(), scale: vi.fn(),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => fills.push([x, y, w, h, context.fillStyle])),
    strokeRect: vi.fn((x: number, y: number, w: number, h: number) => strokes.push([x, y, w, h, context.strokeStyle])),
    beginPath: vi.fn(() => { path.length = 0; }), moveTo: vi.fn(), lineTo: vi.fn(), arc: vi.fn(), stroke: vi.fn(), closePath: vi.fn(),
    // Overlay lanes are drawn as a path of rectangles, one fill per colour.
    rect: vi.fn((x: number, y: number, w: number, h: number) => path.push([x, y, w, h])),
    fill: vi.fn(() => { for (const [x, y, w, h] of path) fills.push([x, y, w, h, context.fillStyle]); })
  };
  const canvas = Object.assign(new EventTarget(), {
    style: { cssText: '', cursor: '' },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
    getContext: () => context,
    setAttribute: vi.fn(), setPointerCapture: vi.fn(), remove: vi.fn()
  });
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { devicePixelRatio: 1 }));
  vi.stubGlobal('ResizeObserver', class {
    observe() { /* Size is read during mount. */ }
    disconnect() { /* Nothing to release. */ }
  });
  const catalog = new VanillaCatalog();
  const renderer = new Canvas2DRenderer((id, dir) => {
    const prototype = catalog.getEntity(id);
    return { ...getRotatedSize(prototype, dir), category: prototype.category };
  });
  renderer.mount({ appendChild: vi.fn() } as unknown as HTMLElement);
  return { renderer, context, fills, strokes };
}

const bp: SpatialBlueprintIR = {
  id: 'lanes', label: 'Lanes', width: 40, height: 30, inputs: [], outputs: [],
  entities: [
    { id: 1, prototypeId: 'transport-belt', tx: 2, ty: 2, dir: 'N' },
    { id: 2, prototypeId: 'transport-belt', tx: 3, ty: 2, dir: 'E' },
    { id: 3, prototypeId: 'assembling-machine-2', tx: 30, ty: 20, dir: 'N' }
  ]
};

it('colours lane loads by band', () => {
  expect([0, 0.3, 0.6, 1, 1.0005, 1.2].map(laneLoadBand)).toEqual(['idle', 'low', 'mid', 'full', 'full', 'over']);
  expect(laneLoadColor(1.2)).toBe('#ff4f5e');
});

it('draws each lane on its side of the travel direction and removes the overlay', () => {
  const { renderer, fills } = harness();
  renderer.render(bp, []);
  fills.length = 0;
  renderer.setOverlay({ cells: [
    { tx: 2, ty: 2, dir: 'N', lanes: [1, 0] },
    { tx: 3, ty: 2, dir: 'E', lanes: [0.3, 1.5] }
  ] });
  // A fitted 40 × 30 plan on a 400 × 300 canvas is about 8 px/tile, the "medium" level: lanes with a 0.12 tile inset.
  expect(fills).toEqual(expect.arrayContaining([
    [2.5, 2.12, 0.38, 0.76, laneLoadColor(1)], // N: the right lane is the eastern half.
    [2.12, 2.12, 0.38, 0.76, laneLoadColor(0)],
    [3.12, 2.5, 0.76, 0.38, laneLoadColor(0.3)], // E: the right lane is the southern half.
    [3.12, 2.12, 0.76, 0.38, laneLoadColor(1.5)]
  ]));
  fills.length = 0;
  renderer.setOverlay(null);
  expect(fills.some(([, , , , color]) => color === laneLoadColor(1.5))).toBe(false);
});

it('moves the camera onto an entity, a tile or an area and outlines it', () => {
  const { renderer, context, strokes } = harness();
  renderer.render(bp, []);
  const [fitScale] = context.scale.mock.lastCall!;
  expect(renderer.focus({ entityIds: [3] })).toBe(true);
  const [scale] = context.scale.mock.lastCall!;
  const [x, y] = context.translate.mock.lastCall!;
  expect(scale).toBeGreaterThan(fitScale);
  // The centre of the 3×3 machine at (31.5; 21.5) becomes the centre of the 400 × 300 canvas.
  expect(x + 31.5 * scale).toBeCloseTo(200);
  expect(y + 21.5 * scale).toBeCloseTo(150);
  expect(strokes).toContainEqual([29.75, 19.75, 3.5, 3.5, '#6fe3ff']);

  expect(renderer.focus({ tile: { tx: 2, ty: 2 } })).toBe(true);
  expect(strokes).toContainEqual([1.75, 1.75, 1.5, 1.5, '#6fe3ff']);
  expect(renderer.focus({ area: { tx: 0, ty: 0, width: 10, height: 5 } })).toBe(true);
  expect(renderer.focus({ entityIds: [404] })).toBe(false);
  strokes.length = 0;
  renderer.focus(null);
  expect(strokes.some(([, , , , color]) => color === '#6fe3ff')).toBe(false);
});
