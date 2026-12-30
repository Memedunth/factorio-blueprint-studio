import type { CardinalDir, EntityPrototype, FluidBoxOffset } from '@fbs/ir';

const DIRS: readonly CardinalDir[] = ['N', 'E', 'S', 'W'];

export function rotateDir(dir: CardinalDir, stepsCW: number): CardinalDir {
  const idx = DIRS.indexOf(dir);
  return DIRS[(idx + stepsCW + 4) % 4]!;
}

export function getRotatedSize(proto: EntityPrototype, dir: CardinalDir): { width: number; height: number } {
  if (proto.rotatable && (dir === 'E' || dir === 'W')) {
    return { width: proto.baseHeight, height: proto.baseWidth };
  }
  return { width: proto.baseWidth, height: proto.baseHeight };
}

export function getRotatedFluidBoxes(proto: EntityPrototype, dir: CardinalDir): FluidBoxOffset[] {
  if (!proto.fluidBoxes?.length) return [];
  const steps = DIRS.indexOf(dir);
  const w = proto.baseWidth;
  const h = proto.baseHeight;
  return proto.fluidBoxes.map((fb) => {
    let dx = fb.dx;
    let dy = fb.dy;
    if (steps === 1) {
      dx = h - 1 - fb.dy;
      dy = fb.dx;
    } else if (steps === 2) {
      dx = w - 1 - fb.dx;
      dy = h - 1 - fb.dy;
    } else if (steps === 3) {
      dx = fb.dy;
      dy = w - 1 - fb.dx;
    }
    return { dx, dy, side: rotateDir(fb.side, steps), role: fb.role };
  });
}
