import type { LoadedGraphics } from '../graphics/GameAssets';

/**
 * An icon from the active atlas (own PBR or imported game sprites) as a CSS sprite.
 * A direct `rect` index or an item/entity `id` (`kind`) can be passed.
 * Without an atlas it shows a coloured square if `color` is given.
 */
export function GameIcon({ graphics, rect, id, kind = 'item', color, size = 20, className }: {
  graphics: LoadedGraphics | null;
  rect?: number;
  id?: string;
  kind?: 'item' | 'entity';
  color?: string;
  size?: number;
  className?: string;
}) {
  const resolvedRect = rect ?? (graphics && id
    ? (kind === 'entity'
      ? (graphics.manifest.entities[id]?.icon ?? graphics.manifest.icons[id])
      : (graphics.manifest.icons[id] ?? graphics.manifest.entities[id]?.icon))
    : undefined);
  const found = graphics && resolvedRect !== undefined ? graphics.manifest.rects[resolvedRect] : undefined;
  if (!graphics || !found) {
    if (!color) return null;
    return (
      <span
        className={className ? `game-icon game-icon--swatch ${className}` : 'game-icon game-icon--swatch'}
        aria-hidden="true"
        style={{ width: size * 0.5, height: size * 0.5, background: color }}
      />
    );
  }
  const [x, y, w, h, page] = found;
  const pageInfo = graphics.manifest.pages[page];
  if (!pageInfo) return null;
  const k = size / Math.max(w, h);
  return (
    <span
      className={className ? `game-icon ${className}` : 'game-icon'}
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        backgroundImage: `url(${graphics.pageUrls[page]})`,
        backgroundSize: `${pageInfo.width * k}px ${pageInfo.height * k}px`,
        backgroundPosition: `${-x * k}px ${-y * k}px`
      }}
    />
  );
}
