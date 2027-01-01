import { getRotatedSize, VanillaCatalog } from '@fbs/data';
import type { CardinalDir, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import {
  beltVariant, Canvas2DRenderer, detailLevel, floorColorOf, pipeVariant, SpatialIndex, SpriteSkin
} from '@fbs/renderer';
import type { DrawEntity, EntityHover, GameGraphicsManifest } from '@fbs/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveEntity } from '../../apps/web/src/components/Drawing';

afterEach(() => vi.unstubAllGlobals());

const catalog = new VanillaCatalog();
function draw(entity: Omit<PlacedEntity, 'id'> & { id?: number }, id = 1): DrawEntity {
  const prototype = catalog.getEntity(entity.prototypeId);
  return { id, ...entity, ...getRotatedSize(prototype, entity.dir), category: prototype.category } as DrawEntity;
}
function lookupOf(entities: DrawEntity[]) {
  const index = new SpatialIndex(entities);
  return (tx: number, ty: number) => index.at(tx + 0.5, ty + 0.5);
}
const belt = (tx: number, ty: number, dir: CardinalDir, id: number) => draw({ prototypeId: 'transport-belt', tx, ty, dir }, id);

describe('sprite choice by neighbours', () => {
  it('curves a belt fed from one side only and keeps it straight when fed from behind or from both sides', () => {
    // The belt at (1,1) goes north; the left neighbour (0,1) goes east into it: a turn "from west to north".
    const target = belt(1, 1, 'N', 1);
    const left = belt(0, 1, 'E', 2);
    expect(beltVariant(target, lookupOf([target, left]))).toBe('W>N');
    const right = belt(2, 1, 'W', 3);
    expect(beltVariant(target, lookupOf([target, right]))).toBe('E>N');
    expect(beltVariant(target, lookupOf([target, left, right]))).toBe('N');
    const behind = belt(1, 2, 'N', 4);
    expect(beltVariant(target, lookupOf([target, left, behind]))).toBe('N');
    // A side neighbour that does not go into the belt does not turn it.
    expect(beltVariant(target, lookupOf([target, belt(0, 1, 'N', 5)]))).toBe('N');
    // An underground belt exit feeds from behind, an entrance does not.
    const exit = draw({ prototypeId: 'underground-belt', tx: 1, ty: 2, dir: 'N', undergroundType: 'output' }, 6);
    expect(beltVariant(target, lookupOf([target, left, exit]))).toBe('N');
    const entrance = draw({ prototypeId: 'underground-belt', tx: 1, ty: 2, dir: 'N', undergroundType: 'input' }, 7);
    expect(beltVariant(target, lookupOf([target, left, entrance]))).toBe('W>N');
  });

  it('joins pipes to pipes, to the open side of pipe-to-ground and to machine fluid connections', () => {
    const pipe = (tx: number, ty: number, id: number) => draw({ prototypeId: 'pipe', tx, ty, dir: 'N' }, id);
    const centre = pipe(5, 5, 1);
    expect(pipeVariant(centre, lookupOf([centre]))).toBe('straight_vertical_single');
    expect(pipeVariant(centre, lookupOf([centre, pipe(5, 4, 2)]))).toBe('ending_up');
    expect(pipeVariant(centre, lookupOf([centre, pipe(5, 4, 2), pipe(5, 6, 3)]))).toBe('straight_vertical');
    expect(pipeVariant(centre, lookupOf([centre, pipe(5, 4, 2), pipe(6, 5, 3)]))).toBe('corner_up_right');
    expect(pipeVariant(centre, lookupOf([centre, pipe(4, 5, 2), pipe(6, 5, 3), pipe(5, 4, 4)]))).toBe('t_up');
    expect(pipeVariant(centre, lookupOf([centre, pipe(4, 5, 2), pipe(6, 5, 3), pipe(5, 4, 4), pipe(5, 6, 5)]))).toBe('cross');
    // An underground pipe connects only on its open side (the entity direction).
    const facing = draw({ prototypeId: 'pipe-to-ground', tx: 6, ty: 5, dir: 'W' }, 6);
    const away = draw({ prototypeId: 'pipe-to-ground', tx: 6, ty: 5, dir: 'E' }, 7);
    expect(pipeVariant(centre, lookupOf([centre, facing]))).toBe('ending_right');
    expect(pipeVariant(centre, lookupOf([centre, away]))).toBe('straight_vertical_single');
    // Chemical plant: fluid connections from the catalog through the application's resolveEntity.
    const plant = { id: 8, prototypeId: 'chemical-plant', tx: 0, ty: 0, dir: 'N' as const, ...resolveEntity('chemical-plant', 'N') };
    const [cx, cy] = plant.fluidConnections![0]!;
    const below = pipe(cx, cy, 9);
    const variant = pipeVariant(below, lookupOf([plant, below]));
    expect(variant).toBe(cy < 0 ? 'ending_down' : 'ending_up');
  });
});

describe('spatial index and detail levels', () => {
  it('returns entities in a rectangle in draw order and finds the one under a point', () => {
    const entities = [belt(0, 0, 'E', 1), draw({ prototypeId: 'assembling-machine-2', tx: 10, ty: 10, dir: 'N' }, 2), belt(30, 30, 'E', 3)];
    const index = new SpatialIndex(entities);
    expect(index.within({ x0: 0, y0: 0, x1: 12, y1: 12 })).toEqual([0, 1]);
    expect(index.within({ x0: 12.5, y0: 12.5, x1: 13, y1: 13 })).toEqual([1]);
    expect(index.at(11.2, 12.9)?.id).toBe(2);
    expect(index.at(13.1, 12)).toBeUndefined();
  });

  it('switches from map colours to silhouettes to full detail by pixels per tile', () => {
    expect([1, 3.9, 4, 15.9, 16, 80].map(detailLevel)).toEqual(['far', 'far', 'mid', 'mid', 'near', 'near']);
  });
});

const layer = (rect: number, extra = {}) => ({ rect, x: -0.5, y: -0.5, w: 1, h: 1, ...extra });
const manifest: GameGraphicsManifest = {
  format: 1, game: 'test', pages: [{ file: 'atlas-0.webp', width: 512, height: 512 }],
  rects: [[0, 0, 64, 64, 0], [64, 0, 64, 64, 0], [128, 0, 64, 64, 0], [192, 0, 64, 64, 0], [256, 0, 192, 192, 0], [0, 64, 64, 64, 0]],
  entities: {
    'transport-belt': { map: '#ffcc00', variants: { N: [layer(0)], 'W>N': [layer(1)], 'start-S': [layer(2)], 'end-N': [layer(3)] } },
    'assembling-machine-2': { map: '#0080ff', dirs: { N: [layer(4, { x: -1.5, y: -1.5, w: 3, h: 3 }), layer(4, { shadow: true })] } }
  },
  icons: { 'iron-gear-wheel': 5 },
  recipeIcons: { 'iron-gear-wheel': 'iron-gear-wheel' }
};

describe('game skin', () => {
  it('draws ground, shadows, objects and alt-mode icons in that order, with belt curves and caps', () => {
    const calls: Array<[string, number, number]> = [];
    const ctx = {
      globalAlpha: 1, fillStyle: '',
      drawImage: vi.fn((_image: unknown, sx: number, sy: number, _sw: number, _sh: number, dx: number, dy: number) => {
        calls.push([ctx.globalAlpha < 1 ? 'shadow' : 'image', sx, sy]);
        void dx; void dy;
      }),
      beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), fillRect: vi.fn()
    } as unknown as CanvasRenderingContext2D & { globalAlpha: number };
    const skin = new SpriteSkin(manifest, [{} as CanvasImageSource]);
    const turning = belt(1, 1, 'N', 1);
    const feeder = belt(0, 1, 'E', 2);
    const straight = belt(1, 0, 'N', 3);
    const machine = { ...draw({ prototypeId: 'assembling-machine-2', tx: 4, ty: 0, dir: 'N' }, 4), recipeId: 'iron-gear-wheel' };
    const all = [turning, feeder, straight, machine];
    skin.prepare(all, lookupOf(all));
    const frame = { level: 'near' as const, pxPerTile: 64, devicePxPerTile: 64 };
    skin.drawGround(ctx, turning, frame);
    skin.drawGround(ctx, straight, frame);
    expect(calls).toEqual([
      ['image', 64, 0], // turn W>N
      ['image', 0, 0], // straight belt north
      ['image', 192, 0] // end: nothing ahead
    ]);
    calls.length = 0;
    ctx.globalAlpha = 0.5;
    skin.drawShadow(ctx, machine, frame);
    ctx.globalAlpha = 1;
    skin.drawObject(ctx, machine, frame);
    skin.drawOverlay(ctx, machine, frame);
    expect(calls).toEqual([['shadow', 256, 0], ['image', 256, 0], ['image', 0, 64]]);
    expect(skin.mapColor(machine)).toBe('#0080ff');
  });

  it('draws a starting cap behind a belt nobody feeds', () => {
    const ctx = { drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
    const skin = new SpriteSkin(manifest, [{} as CanvasImageSource]);
    const lone = belt(3, 3, 'N', 1);
    skin.prepare([lone], lookupOf([lone]));
    skin.drawGround(ctx, lone, { level: 'near', pxPerTile: 64, devicePxPerTile: 64 });
    const sources = vi.mocked(ctx.drawImage).mock.calls.map((call) => [call[1], call[6]]);
    // A straight belt, start on the tile behind (y + 1) and end on the tile ahead (y − 1).
    expect(sources).toEqual([[0, 3], [128, 4], [192, 2]]);
  });

  it('takes names that every object knows for names the atlas does not have', () => {
    const skin = new SpriteSkin(manifest, [{} as CanvasImageSource]);
    const odd = { ...belt(0, 0, 'N', 1), prototypeId: 'constructor', recipeId: 'constructor', splitterFilterItemId: '__proto__', width: 3, height: 3 };
    const unknown = { ...odd, prototypeId: 'some-mod-machine' };
    const painted = (entity: DrawEntity) => {
      const ctx = { fillStyle: '', drawImage: vi.fn(), beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), closePath: vi.fn(), save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn() };
      const frame = { level: 'near' as const, pxPerTile: 64, devicePxPerTile: 64 };
      skin.prepare([entity], lookupOf([entity]));
      skin.drawObject(ctx as never, entity, frame);
      skin.drawOverlay(ctx as never, entity, frame);
      return [ctx.fillRect.mock.calls.length, ctx.drawImage.mock.calls.length, ctx.arc.mock.calls.length, skin.mapColor(entity)];
    };
    expect(painted(odd)).toEqual(painted(unknown));
    expect(floorColorOf('constructor')).toBe(floorColorOf('some-mod-floor'));
  });
});

describe('renderer with a skin', () => {
  it('draws map colours far away, reports hovered entities and keeps one frame per burst of events', () => {
    const fills: string[] = [];
    const ctx = {
      fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1,
      setTransform: vi.fn(), translate: vi.fn(), scale: vi.fn(), fillRect: vi.fn(() => fills.push(ctx.fillStyle)),
      strokeRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), arc: vi.fn(), fill: vi.fn(),
      drawImage: vi.fn()
    };
    const canvas = Object.assign(new EventTarget(), {
      width: 0, height: 0, style: { cssText: '', cursor: '' },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
      getContext: () => ctx, setAttribute: vi.fn(), setPointerCapture: vi.fn(), remove: vi.fn()
    });
    const frames: Array<() => void> = [];
    vi.stubGlobal('document', { createElement: () => canvas });
    vi.stubGlobal('window', Object.assign(new EventTarget(), { devicePixelRatio: 1 }));
    vi.stubGlobal('ResizeObserver', class { observe() { /* the size is read during mount */ } disconnect() { /* */ } });
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback));
    vi.stubGlobal('cancelAnimationFrame', () => { /* */ });
    const hovers: Array<EntityHover | null> = [];
    const renderer = new Canvas2DRenderer(resolveEntity, {}, {
      skin: new SpriteSkin(manifest, [{} as CanvasImageSource]),
      onHover: (hover) => hovers.push(hover)
    });
    const bp: SpatialBlueprintIR = {
      id: 'big', label: 'Big', width: 400, height: 300, inputs: [], outputs: [],
      entities: [{ id: 1, prototypeId: 'transport-belt', tx: 0, ty: 0, dir: 'N' }, { id: 2, prototypeId: 'assembling-machine-2', tx: 10, ty: 10, dir: 'N' }]
    };
    renderer.mount({ appendChild: vi.fn() } as unknown as HTMLElement);
    renderer.render(bp, []);
    // Several events before a frame give one frame.
    renderer.resetViewport();
    renderer.resetViewport();
    expect(frames).toHaveLength(1);
    frames.shift()!();
    // At a scale of ~0.9 pixels per tile — map colours without sprites.
    expect(fills).toEqual(expect.arrayContaining(['#ffcc00', '#0080ff']));
    expect(ctx.drawImage).not.toHaveBeenCalled();
    // Hover works only closer in: zoom to the machine and point the cursor at it.
    const [fitX, fitY] = ctx.translate.mock.lastCall! as [number, number];
    const fit = ctx.scale.mock.lastCall![0] as number;
    canvas.dispatchEvent(Object.assign(new Event('wheel', { cancelable: true }), {
      clientX: fitX + 11.5 * fit, clientY: fitY + 11.5 * fit, deltaY: -3000, deltaMode: 0
    }));
    renderer.flush();
    expect(ctx.drawImage).toHaveBeenCalled();
    const scale = ctx.scale.mock.lastCall![0] as number;
    const [x, y] = ctx.translate.mock.lastCall! as [number, number];
    canvas.dispatchEvent(Object.assign(new Event('pointermove'), { pointerId: 1, clientX: x + 11.5 * scale, clientY: y + 11.5 * scale }));
    expect(hovers.at(-1)?.entity.prototypeId).toBe('assembling-machine-2');
    canvas.dispatchEvent(new Event('pointerleave'));
    expect(hovers.at(-1)).toBeNull();
    renderer.destroy();
  });
});
