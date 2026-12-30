import { describe, expect, it, vi } from 'vitest';
import { drawGround, groundPixels } from '../../packages/renderer/src/ground';

describe('ground under sprites', () => {
  it('tiles without seams and repeats byte for byte', () => {
    const size = 128;
    const a = groundPixels(size);
    expect(groundPixels(size)).toEqual(a);
    const luma = (x: number, y: number) => a[(y * size + x) * 4 + 1]!;
    let edge = 0;
    let inner = 0;
    for (let i = 0; i < size; i++) {
      edge += Math.abs(luma(0, i) - luma(size - 1, i)) + Math.abs(luma(i, 0) - luma(i, size - 1));
      inner += Math.abs(luma(64, i) - luma(63, i)) + Math.abs(luma(i, 64) - luma(i, 63));
    }
    expect(edge).toBeLessThan(inner * 1.5);
  });

  it('falls back to a plain colour without a canvas', () => {
    const ctx = { fillRect: vi.fn(), drawImage: vi.fn(), fillStyle: '' };
    drawGround(ctx as unknown as CanvasRenderingContext2D, { x0: 0, y0: 0, x1: 10, y1: 5 }, 1);
    expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 10, 5);
    expect(ctx.drawImage).not.toHaveBeenCalled();
  });
});
