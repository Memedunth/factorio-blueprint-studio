/**
 * A deterministic shelf packer of rectangles into atlas pages (browser version).
 * The algorithm matches `tools/sprite-gen/src/pack.ts`.
 */

export interface PackInput {
  readonly width: number;
  readonly height: number;
}

export interface Placement {
  readonly page: number;
  readonly x: number;
  readonly y: number;
}

export interface PackResult {
  readonly placements: Placement[];
  readonly pages: Array<{ width: number; height: number }>;
}

export function packShelves(items: readonly PackInput[], pageSize = 4096, padding = 4): PackResult {
  const order = items.map((_, index) => index)
    .sort((a, b) => items[b]!.height - items[a]!.height || items[b]!.width - items[a]!.width || a - b);
  const placements: Placement[] = new Array(items.length);
  const pages: Array<{ width: number; height: number }> = [];
  let page = -1;
  let x = 0;
  let y = 0;
  let shelf = 0;
  const openPage = () => {
    page += 1;
    pages.push({ width: 0, height: 0 });
    x = 0;
    y = 0;
    shelf = 0;
  };
  openPage();
  for (const index of order) {
    const width = items[index]!.width + 2 * padding;
    const height = items[index]!.height + 2 * padding;
    if (width > pageSize || height > pageSize) {
      throw new Error(`Sprite ${items[index]!.width}×${items[index]!.height} does not fit a ${pageSize}px page`);
    }
    if (x + width > pageSize) {
      x = 0;
      y += shelf;
      shelf = 0;
    }
    if (y + height > pageSize) openPage();
    placements[index] = { page, x: x + padding, y: y + padding };
    x += width;
    shelf = Math.max(shelf, height);
    const current = pages[page]!;
    current.width = Math.max(current.width, x);
    current.height = Math.max(current.height, y + shelf);
  }
  return { placements, pages };
}
