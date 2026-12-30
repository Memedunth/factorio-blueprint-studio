import { describe, expect, it } from 'vitest';
import { legendTiles } from '../../apps/web/src/components/DrawingLegend';
import { drawingBackground, floorColor } from '../../packages/renderer/src/Canvas2DRenderer';

const drawing = { id: 'b', label: 'b', width: 3, height: 1, inputs: [], outputs: [], entities: [] };

/** Relative luminance of the colour `#rrggbb` per WCAG. */
function luminance(color: string): number {
  return [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!, 0);
}

describe('platform foundation on the drawing', () => {
  it('is listed in the legend with its tile count', () => {
    const tiles = [0, 1, 2].map((tx) => ({ prototypeId: 'space-platform-foundation', tx, ty: 0 }));
    expect(legendTiles({ ...drawing, tiles })).toEqual([{ prototypeId: 'space-platform-foundation', count: 3 }]);
    expect(legendTiles(drawing)).toEqual([]);
  });

  it('stands out from the background', () => {
    expect((luminance(floorColor) + 0.05) / (luminance(drawingBackground) + 0.05)).toBeGreaterThan(2.5);
  });
});
