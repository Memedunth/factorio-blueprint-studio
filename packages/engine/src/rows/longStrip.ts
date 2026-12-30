import type { SpatialBlueprintIR } from '@fbs/ir';

/** A layout more elongated than this side ratio is a strip. */
export const stripRatio = 4;
/** A shorter strip does not bother the player: it is an ordinary stack of a few workshops. */
const stripLength = 128;

type Size = Pick<SpatialBlueprintIR, 'width' | 'height'>;
export const sideRatio = ({ width, height }: Size): number => Math.max(width / height, height / width);

/** Whether the blueprint is a long thin strip: both elongated and long. */
export function isLongStrip(size: Size): boolean {
  return sideRatio(size) > stripRatio && Math.max(size.width, size.height) > stripLength;
}

/** Whether a smaller blueprint is worth showing before the search ends: each one costs a full check and encoding. */
export function worthShowing(area: number, shown: number): boolean {
  return area < shown * 0.97;
}

/** By how much a neat arrangement of the same workshops may be larger than a thin blueprint it replaces. */
const tidyGrowth = 0.25;
export function areaBesideStrip(strip: Size): number {
  return strip.width * strip.height * (1 + tidyGrowth);
}

/** The area blueprints are compared by: a thin one, even if short, must be noticeably smaller than a squarer one. */
export function tidyArea(size: Size): number {
  return sideRatio(size) > stripRatio ? areaBesideStrip(size) : size.width * size.height;
}
