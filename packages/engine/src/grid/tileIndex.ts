/** The tiles one item covers. */
export interface TileBox {
  tx: number;
  ty: number;
  width: number;
  height: number;
}

/** The largest bounding box (tiles) kept as a flat grid; sparser items are kept in a map of string keys. */
const maxGridTiles = 1 << 25;

/**
 * Index of the last of `count` items on each tile, `-1` on a free one: the answers of a map of `"tx,ty"` keys filled in
 * item order, from a flat grid over the bounding box of the items. `boxOf` may be asked twice per item.
 */
export function tileIndex(count: number, boxOf: (index: number) => TileBox): (tx: number, ty: number) => number {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  let whole = true;
  for (let index = 0; index < count; index++) {
    const { tx, ty, width, height } = boxOf(index);
    if (!(width > 0 && height > 0)) continue;
    if (tx < left) left = tx;
    if (ty < top) top = ty;
    if (tx + width > right) right = tx + width;
    if (ty + height > bottom) bottom = ty + height;
    whole &&= Number.isInteger(tx) && Number.isInteger(ty) && Number.isInteger(width) && Number.isInteger(height);
  }
  if (!(left < right)) return () => -1;
  const columns = right - left;
  if (!whole || columns * (bottom - top) > maxGridTiles) {
    const map = new Map<string, number>();
    for (let index = 0; index < count; index++) {
      const { tx, ty, width, height } = boxOf(index);
      for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) map.set(`${tx + dx},${ty + dy}`, index);
    }
    return (tx, ty) => map.get(`${tx},${ty}`) ?? -1;
  }
  /** Index of the item plus one; zero is a free tile. */
  const grid = new Int32Array(columns * (bottom - top));
  for (let index = 0; index < count; index++) {
    const { tx, ty, width, height } = boxOf(index);
    for (let dy = 0; dy < height; dy++) {
      const start = (ty + dy - top) * columns + tx - left;
      for (let at = start; at < start + width; at++) grid[at] = index + 1;
    }
  }
  return (tx, ty) => tx >= left && tx < right && ty >= top && ty < bottom ? (grid[(ty - top) * columns + tx - left] ?? 0) - 1 : -1;
}
