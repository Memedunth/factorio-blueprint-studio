import { VanillaCatalog, loadSpaceAgeCatalog } from '@fbs/data';
import { CROSSING_KINDS, buildCrossing, type CrossingKind } from '@fbs/engine';
import { buildRailwayGraphics } from '../../../apps/web/src/graphics/railwayGraphics';

/** Pictures of the crossings for the form of the site: the centre lines of the rails around one crossing, as SVG paths. */

/** Tiles around the middle of a crossing that a picture shows; the same for all, so their sizes compare. */
export const PREVIEW = { width: 60, height: 40 } as const;
export interface CrossingPreview { readonly ground: string; readonly ramp: string; readonly bridge: string }

const catalog = await loadSpaceAgeCatalog();
// The ramps get their level from the plain catalogue (`railwayGraphics.ts`).
const graphics = buildRailwayGraphics(new VanillaCatalog());
const short = (value: number) => String(Math.round(value * 10) / 10);

function previewOf(crossing: CrossingKind): CrossingPreview {
  const { rails, ports } = buildCrossing(catalog, 'right', 'ringless', undefined, crossing);
  const { width, height } = PREVIEW;
  const paths = { ground: '', ramp: '', bridge: '' };
  for (const { prototypeId, direction, tx, ty } of rails) {
    const piece = graphics.pieces[prototypeId]!;
    const at = ([x, y]: readonly [number, number]) => `${short(x + tx + width / 2)} ${short(y + ty + height / 2)}`;
    const line = piece.directions[direction]!.path!;
    const [first, last] = [line[0]!, line[line.length - 1]!];
    // One curve through the middle of a rail instead of its many points.
    const middle = line[(line.length - 1) / 2];
    paths[piece.level ?? 'ground'] += `M${at(first)}${middle ? `Q${at([2 * middle[0] - (first[0] + last[0]) / 2, 2 * middle[1] - (first[1] + last[1]) / 2])} ` : 'L'}${at(last)}`;
  }
  // The roads go on to the edge of the picture.
  for (const { x2, y2 } of ports) {
    const [x, y] = [x2 / 2 + width / 2, y2 / 2 + height / 2];
    const isRow = Math.abs(x2) > Math.abs(y2);
    paths.ground += `M${short(x)} ${short(y)}${isRow ? `H${x2 < 0 ? 0 : width}` : `V${y2 < 0 ? 0 : height}`}`;
  }
  return paths;
}

export const crossingPreviews = (): Readonly<Record<CrossingKind, CrossingPreview>> => (
  Object.fromEntries(CROSSING_KINDS.map((kind) => [kind, previewOf(kind)])) as Record<CrossingKind, CrossingPreview>);

/** Source of `apps/web/src/kinds/rail/crossingPreviews.ts`. */
export function previewSource(): string {
  const entries = Object.entries(crossingPreviews()).map(([kind, { ground, ramp, bridge }]) => (
    `  ${kind.includes('-') ? `'${kind}'` : kind}: {\n    ground: '${ground}',\n    ramp: '${ramp}',\n    bridge: '${bridge}'\n  }`));
  return `import type { CrossingKind } from '@fbs/engine';

/** Junction pictures for the form. Written by \`npm run rail:junctions -- previews\`; do not edit by hand. */
export const crossingPreviewSize = { width: ${PREVIEW.width}, height: ${PREVIEW.height} } as const;
export const crossingPreviews: Readonly<Record<CrossingKind, { readonly ground: string; readonly ramp: string; readonly bridge: string }>> = {
${entries.join(',\n')}
};
`;
}
