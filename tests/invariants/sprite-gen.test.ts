import { describe, expect, it } from 'vitest';
import { gameNames, planAtlas, finishManifest } from '../../tools/sprite-gen/src/build';
import { entitySpec, iconLayers, mapColor, toHex } from '../../tools/sprite-gen/src/entities';
import { localized, parseLocale } from '../../tools/sprite-gen/src/locale';
import { packShelves } from '../../tools/sprite-gen/src/pack';
import { fourWay, spriteLayers } from '../../tools/sprite-gen/src/sprites';

/**
 * Atlas generator from the prototype dump. The nodes below repeat the shapes of the sprite descriptions of the 2.1.25
 * dump (only numbers and paths, no graphics), so the test runs without the game installed.
 */

describe('sprite definitions', () => {
  it('reads layers, shadows and skips glow, additive light and runtime tint masks', () => {
    const layers = spriteLayers({
      layers: [
        { filename: '__base__/a.png', width: 214, height: 237, frame_count: 32, line_length: 8, shift: [0, -0.2], scale: 0.5 },
        { filename: '__base__/a-shadow.png', width: 260, height: 162, frame_count: 32, line_length: 8, draw_as_shadow: true, scale: 0.5 },
        { filename: '__base__/glow.png', size: 64, draw_as_glow: true },
        { filename: '__base__/mask.png', size: 64, apply_runtime_tint: true },
        { filename: '__base__/light.png', size: 64, blend_mode: 'additive' }
      ]
    });
    expect(layers).toEqual([
      { file: '__base__/a.png', x: 0, y: 0, width: 214, height: 237, shift: [0, -0.2], scale: 0.5, shadow: false },
      { file: '__base__/a-shadow.png', x: 0, y: 0, width: 260, height: 162, shift: [0, 0], scale: 0.5, shadow: true }
    ]);
  });

  it('puts every direction of a rotated animation on its own row of frames', () => {
    // `belt_animation_set.animation_set`: 16 frames per line, 20 direction lines, no `line_length`.
    const belt = { filename: '__base__/belt.png', size: 128, scale: 0.5, frame_count: 16, direction_count: 20 };
    expect(spriteLayers(belt, { direction: 4 })[0]).toMatchObject({ x: 0, y: 512 });
    expect(spriteLayers(belt, { direction: 4, frame: 3 })[0]).toMatchObject({ x: 384, y: 512 });
    // RotatedSprite without frames: the directions are in one line.
    expect(spriteLayers({ filename: '__base__/pole.png', width: 72, height: 220, direction_count: 4 }, { direction: 2 })[0])
      .toMatchObject({ x: 144, y: 0 });
  });

  it('reads stripes, multiple files and explicit positions', () => {
    const stripes = { width: 100, height: 50, frame_count: 4, stripes: [
      { filename: '__base__/s1.png', width_in_frames: 2, height_in_frames: 1 },
      { filename: '__base__/s2.png', width_in_frames: 2, height_in_frames: 1 }
    ] };
    expect(spriteLayers(stripes, { frame: 3 })[0]).toMatchObject({ file: '__base__/s2.png', x: 100, y: 0 });
    const files = { filenames: ['__base__/f1.png', '__base__/f2.png'], lines_per_file: 2, line_length: 4, size: 10, frame_count: 16 };
    expect(spriteLayers(files, { frame: 9 })[0]).toMatchObject({ file: '__base__/f2.png', x: 10, y: 0 });
    expect(spriteLayers({ filename: '__base__/p.png', size: [8, 6], position: [16, 12] })[0]).toMatchObject({ x: 16, y: 12, width: 8, height: 6 });
  });

  it('reads Sprite4Way as per-direction nodes, sheets with 4 or 2 frames, or one sprite for all', () => {
    const perDir = fourWay({ north: { filename: '__base__/n.png', size: 4 }, east: { filename: '__base__/e.png', size: 4 } })!;
    expect(perDir.E[0]!.file).toBe('__base__/e.png');
    expect(perDir.S[0]!.file).toBe('__base__/n.png');
    const sheet = fourWay({ sheet: { filename: '__base__/sheet.png', width: 105, height: 79, scale: 0.5 } })!;
    expect([sheet.N, sheet.E, sheet.S, sheet.W].map((layers) => layers[0]!.x)).toEqual([0, 105, 210, 315]);
    const tank = fourWay({ sheets: [{ filename: '__base__/tank.png', frames: 2, width: 219, height: 235 }] })!;
    expect([tank.N, tank.E, tank.S, tank.W].map((layers) => layers[0]!.x)).toEqual([0, 219, 0, 219]);
    expect(fourWay({ filename: '__base__/one.png', size: 2 })!.W[0]!.file).toBe('__base__/one.png');
  });
});

describe('entity graphics', () => {
  it('maps belt rows to straight, curved, starting and ending variants', () => {
    const spec = entitySpec('transport-belt', {
      belt_animation_set: { animation_set: { filename: '__base__/belt.png', size: 128, scale: 0.5, frame_count: 16, direction_count: 20 } }
    });
    expect(spec.variants!.E![0]!.y).toBe(0);
    expect(spec.variants!.N![0]!.y).toBe(2 * 128);
    expect(spec.variants!['E>N']![0]!.y).toBe(4 * 128);
    expect(spec.variants!['W>S']![0]!.y).toBe(11 * 128);
    expect(spec.variants!['start-S']![0]!.y).toBe(12 * 128);
    expect(spec.variants!['end-E']![0]!.y).toBe(19 * 128);
  });

  it('keeps inserter platform per direction and the hand separately', () => {
    const spec = entitySpec('inserter', {
      platform_picture: { sheet: { filename: '__base__/platform.png', width: 105, height: 79, scale: 0.5 } },
      hand_base_picture: { filename: '__base__/base.png', width: 32, height: 136, scale: 0.25 },
      hand_open_picture: { filename: '__base__/open.png', width: 72, height: 164, scale: 0.25 }
    });
    expect(spec.dirs!.W[0]!.x).toBe(315);
    expect(spec.hand).toMatchObject({ base: { file: '__base__/base.png' }, open: { file: '__base__/open.png' } });
  });

  it('picks pipe pictures by name and falls back to common graphics keys for other types', () => {
    const pipe = entitySpec('pipe', { pictures: { straight_vertical: { filename: '__base__/v.png', size: 128 }, cross: { filename: '__base__/x.png', size: 128 } } });
    expect(Object.keys(pipe.variants!)).toEqual(['straight_vertical', 'cross']);
    expect(entitySpec('mystery-type', { picture: { filename: '__base__/m.png', size: 64 } }).dirs!.N[0]!.file).toBe('__base__/m.png');
  });

  it('puts a folded turret on its base, turned by direction, and reads a single wall', () => {
    const turret = entitySpec('ammo-turret', {
      graphics_set: { base_visualisation: { animation: { layers: [{ filename: '__base__/base.png', size: 128 }] } } },
      folded_animation: { layers: [{ filename: '__base__/gun.png', size: 100, frame_count: 1, line_length: 1, direction_count: 8 }] }
    });
    expect(turret.dirs!.N.map(({ file, y }) => [file, y])).toEqual([['__base__/base.png', 0], ['__base__/gun.png', 0]]);
    expect(turret.dirs!.E[1]!.y).toBe(200);
    expect(turret.dirs!.W[1]!.y).toBe(600);
    const flame = entitySpec('fluid-turret', {
      folded_animation: { north: { filename: '__base__/n.png', size: 64 }, east: { filename: '__base__/e.png', size: 64 } }
    });
    expect(flame.dirs!.E[0]!.file).toBe('__base__/e.png');
    expect(entitySpec('wall', { pictures: { single: [{ filename: '__base__/w.png', size: 64 }] } }).dirs!.S[0]!.file).toBe('__base__/w.png');
  });

  it('handles Space Age entity types and 2.1 logistic-container robot_door animation', () => {
    const sprite = (file: string, size = 64) => ({ filename: file, size });
    expect(entitySpec('lightning-attractor', { chargable_graphics: { picture: sprite('__space-age__/lr.png') } }).dirs!.N[0]!.file)
      .toBe('__space-age__/lr.png');
    expect(entitySpec('fusion-reactor', { graphics_set: { structure: sprite('__space-age__/fr.png') } }).dirs!.N[0]!.file)
      .toBe('__space-age__/fr.png');
    const fgen = entitySpec('fusion-generator', {
      graphics_set: {
        north_graphics_set: { animation: sprite('__space-age__/fg-n.png') },
        east_graphics_set: { animation: sprite('__space-age__/fg-e.png') },
        south_graphics_set: { animation: sprite('__space-age__/fg-s.png') },
        west_graphics_set: { animation: sprite('__space-age__/fg-w.png') }
      }
    });
    expect(fgen.dirs!.E[0]!.file).toBe('__space-age__/fg-e.png');
    expect(entitySpec('logistic-container', { robot_door: { animation: sprite('__base__/chest.png') } }).dirs!.N[0]!.file)
      .toBe('__base__/chest.png');
    expect(entitySpec('rail-support', { graphics_set: { structure: sprite('__elevated-rails__/rs.png') } }).dirs!.N[0]!.file)
      .toBe('__elevated-rails__/rs.png');
    expect(entitySpec('cargo-bay', { graphics_set: { picture: [{ layers: [sprite('__space-age__/cb.png')] }] } }).dirs!.N[0]!.file)
      .toBe('__space-age__/cb.png');
  });

  it('reads icons and map colours like the game', () => {
    expect(iconLayers({ icon: '__base__/i.png' })).toEqual([{ file: '__base__/i.png', size: 64 }]);
    expect(iconLayers({ icons: [{ icon: '__base__/a.png', icon_size: 32 }, { icon: '__base__/b.png', scale: 0.25, shift: [4, -4] }] }))
      .toEqual([{ file: '__base__/a.png', size: 32 }, { file: '__base__/b.png', size: 64, scale: 0.25, shift: [4, -4] }]);
    expect(toHex({ r: 1, g: 0.5, b: 0 })).toBe('#ff8000');
    expect(toHex([16, 32, 48])).toBe('#102030');
    const chart = { default_friendly_color: { r: 0.1, g: 0.1, b: 0.1 }, default_friendly_color_by_type: { 'transport-belt': { r: 1, g: 1, b: 0 } } };
    expect(mapColor({ map_color: { r: 0, g: 0, b: 1 } }, 'assembling-machine', chart)).toBe('#0000ff');
    expect(mapColor({}, 'transport-belt', chart)).toBe('#ffff00');
    expect(mapColor({}, 'lamp', chart)).toBe('#1a1a1a');
  });
});

describe('atlas plan', () => {
  const dump = {
    'utility-constants': { default: { chart: { default_friendly_color: { r: 0.5, g: 0.5, b: 0.5 } } } },
    'assembling-machine': { asm: { graphics_set: { animation: { layers: [
      { filename: '__base__/asm.png', width: 128, height: 128, scale: 0.5, shift: [0, -0.25] },
      { filename: '__base__/asm-shadow.png', width: 192, height: 96, scale: 0.5, shift: [1, 0.5], draw_as_shadow: true }
    ] } } } },
    'electric-pole': { pole: { pictures: { filename: '__base__/pole.png', width: 72, height: 220, direction_count: 4, scale: 0.5 } } },
    item: { asm: { icon: '__base__/asm-icon.png' }, plate: { icon: '__base__/plate.png' } },
    fluid: { water: { icon: '__base__/water.png' } },
    recipe: { 'make-plate': {}, 'own-icon': { icon: '__base__/own.png' } }
  };
  const catalog = {
    entities: [{ id: 'asm', type: 'assembling-machine' }, { id: 'pole', type: 'electric-pole' }],
    items: [{ id: 'asm' }, { id: 'plate' }],
    fluids: [{ id: 'water' }],
    recipes: [{ id: 'make-plate', results: [{ id: 'plate' }] }, { id: 'own-icon', results: [{ id: 'plate' }] }]
  };

  it('dedupes images, places layers around the entity centre and links recipe icons', () => {
    const plan = planAtlas(dump, catalog);
    // asm + shadow + pole + icons of asm, plate, water, own-icon.
    expect(plan.requests).toHaveLength(7);
    const asm = plan.entities.asm!;
    expect(asm.dirs!.N).toEqual([
      // The entity icon became the first image, so the layers are 1 and 2.
      { rect: 1, x: -1, y: -1.25, w: 2, h: 2 },
      { rect: 2, x: -0.5, y: -0.25, w: 3, h: 1.5, shadow: true }
    ]);
    expect(asm.dirs!.E).toEqual(asm.dirs!.N);
    expect(asm.map).toBe('#808080');
    expect(plan.icons.asm).toBe(asm.icon);
    expect(plan.recipeIcons).toEqual({ 'make-plate': 'plate', 'own-icon': 'recipe:own-icon' });
    const packed = packShelves(plan.requests);
    const manifest = finishManifest(plan, packed.placements, packed.pages.map((page, i) => ({ file: `atlas-${i}.webp`, ...page })), '2.1.25');
    expect(manifest.rects[1]![2]).toBe(128);
    expect(manifest.rects[0]![2]).toBe(64);
    expect(manifest.format).toBe(1);
  });

  it('is deterministic', () => {
    expect(JSON.stringify(planAtlas(dump, catalog))).toBe(JSON.stringify(planAtlas(dump, catalog)));
  });
});

describe('packing and names', () => {
  it('packs rectangles without overlap and opens a new page when full', () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ width: 30 + (i * 7) % 50, height: 20 + (i * 13) % 60 }));
    const { placements, pages } = packShelves(items, 256, 2);
    expect(pages.length).toBeGreaterThan(1);
    for (let a = 0; a < items.length; a++) {
      const pa = placements[a]!;
      expect(pa.x + items[a]!.width).toBeLessThanOrEqual(256);
      expect(pa.y + items[a]!.height).toBeLessThanOrEqual(256);
      for (let b = a + 1; b < items.length; b++) {
        const pb = placements[b]!;
        if (pa.page !== pb.page) continue;
        const apart = pa.x + items[a]!.width <= pb.x || pb.x + items[b]!.width <= pa.x
          || pa.y + items[a]!.height <= pb.y || pb.y + items[b]!.height <= pa.y;
        expect(apart).toBe(true);
      }
    }
  });

  it('reads locale sections, resolves references and falls back to product names for recipes', () => {
    const sections = parseLocale([
      '[item-name]', 'plate=Plate', 'asm=__ENTITY__asm__', '; comment', '',
      '[entity-name]', 'asm=Assembler', 'pole=Pole', '[fluid-name]', 'water=Water', '[recipe-name]', 'own-icon=Own recipe'
    ].join('\r\n'));
    expect(localized(sections, 'item-name', 'asm')).toBe('Assembler');
    const names = gameNames(sections, {
      entities: [{ id: 'asm', type: 'assembling-machine' }, { id: 'pole', type: 'electric-pole' }],
      items: [{ id: 'plate' }, { id: 'asm' }],
      fluids: [{ id: 'water' }],
      recipes: [{ id: 'make-plate', results: [{ id: 'plate' }] }, { id: 'own-icon', results: [{ id: 'plate' }] }]
    });
    expect(names).toEqual({
      entity: { asm: 'Assembler', pole: 'Pole' },
      item: { plate: 'Plate', asm: 'Assembler', pole: 'Pole' },
      fluid: { water: 'Water' },
      recipe: { 'own-icon': 'Own recipe', 'make-plate': 'Plate' }
    });
  });
});
