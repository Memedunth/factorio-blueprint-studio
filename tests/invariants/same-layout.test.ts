import { describe, expect, it } from 'vitest';
import { sameLayout } from '@fbs/engine';
import type { PlacedEntity } from '@fbs/ir';

interface Layout { width: number; height: number; entities: PlacedEntity[] }

/** The duplicate check before: a 32-bit FNV-1a over `String(value)` of every compared field. */
function referenceFingerprint({ width, height, entities }: Layout): string {
  let hash = 0x811c9dc5;
  const mix = (value: string | number | undefined) => {
    const text = String(value ?? '');
    for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
    hash = Math.imul(hash ^ 0x2c, 0x01000193) >>> 0;
  };
  for (const entity of entities) {
    mix(entity.prototypeId); mix(entity.tx); mix(entity.ty); mix(entity.dir); mix(entity.recipeId);
    mix(entity.undergroundType); mix(entity.splitterInputPriority); mix(entity.splitterOutputPriority); mix(entity.splitterFilterItemId);
  }
  return `${width}x${height}:${entities.length}:${hash.toString(16)}`;
}

function sampleLayout(): Layout {
  const entities: PlacedEntity[] = [];
  let id = 1;
  for (const tx of [0, 1, 9, 10, 99, 100, 1234, -5]) for (const ty of [0, 3, 17, 2048]) {
    entities.push({ id: id++, prototypeId: 'transport-belt', tx, ty, dir: 4 });
    entities.push({
      id: id++, prototypeId: 'splitter', tx: ty, ty: tx, dir: 12, splitterInputPriority: 'left', splitterOutputPriority: 'right',
      splitterFilterItemId: 'iron-plate'
    });
    entities.push({ id: id++, prototypeId: 'underground-belt', tx, ty: tx, dir: 8, undergroundType: 'output' });
    entities.push({ id: id++, prototypeId: 'assembling-machine-2', tx: tx + 1, ty, dir: 0, recipeId: 'iron-gear-wheel' });
  }
  return { width: 37, height: 2100, entities };
}

const copy = ({ width, height, entities }: Layout): Layout => ({ width, height, entities: entities.map((entity) => ({ ...entity })) });

/** Single-field changes of entity `index`, each a different layout for both checks. */
function variants(layout: Layout, index: number): Layout[] {
  const changed = (patch: Partial<PlacedEntity>): Layout => {
    const next = copy(layout);
    next.entities[index] = { ...next.entities[index]!, ...patch };
    return next;
  };
  const entity = layout.entities[index]!;
  return [
    { ...copy(layout), width: layout.width + 1 },
    { ...copy(layout), height: layout.height - 1 },
    { ...copy(layout), entities: layout.entities.slice(0, -1) },
    changed({ tx: entity.tx + 1 }),
    changed({ ty: entity.ty - 1 }),
    changed({ dir: entity.dir === 0 ? 4 : 0 }),
    changed({ prototypeId: 'fast-transport-belt' }),
    changed({ recipeId: entity.recipeId ? undefined : 'copper-cable' }),
    changed({ undergroundType: entity.undergroundType === 'input' ? 'output' : 'input' }),
    changed({ splitterInputPriority: entity.splitterInputPriority ? undefined : 'right' }),
    changed({ splitterOutputPriority: entity.splitterOutputPriority === 'left' ? 'right' : 'left' }),
    changed({ splitterFilterItemId: entity.splitterFilterItemId ? undefined : 'copper-plate' })
  ];
}

describe('sameLayout', () => {
  it('finds a copy the same layout and ignores IDs and wires', () => {
    const layout = sampleLayout();
    const renumbered = copy(layout);
    renumbered.entities.forEach((entity, index) => {
      entity.id = 1000 + index;
      entity.controlBehavior = {};
    });
    expect(sameLayout(layout, layout)).toBe(true);
    expect(sameLayout(layout, copy(layout))).toBe(true);
    expect(sameLayout(layout, renumbered)).toBe(true);
    expect(referenceFingerprint(renumbered)).toBe(referenceFingerprint(layout));
  });

  it('gives the verdict of the former fingerprint on every single-field change', () => {
    const layout = sampleLayout();
    for (const index of [0, 1, 2, 3, layout.entities.length - 1]) {
      for (const other of variants(layout, index)) {
        expect(sameLayout(layout, other)).toBe(false);
        expect(sameLayout(other, layout)).toBe(false);
        expect(referenceFingerprint(other)).not.toBe(referenceFingerprint(layout));
      }
    }
  });

  it('compares entities in array order', () => {
    const layout = sampleLayout();
    const swapped = copy(layout);
    [swapped.entities[0], swapped.entities[1]] = [swapped.entities[1]!, swapped.entities[0]!];
    expect(sameLayout(layout, swapped)).toBe(false);
    expect(referenceFingerprint(swapped)).not.toBe(referenceFingerprint(layout));
  });
});
