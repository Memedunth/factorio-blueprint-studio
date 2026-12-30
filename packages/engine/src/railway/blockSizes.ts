import { crossingSpec, type CrossingKind } from './crossingKinds.js';

/** Width and height of a block in tiles, from the middle of one road to the middle of the next. */
export interface BlockSize { readonly pitch: number; readonly height: number }

/**
 * Shapes of a block that a player can choose.
 * - `dense`: as low as the workshops allow, for the smallest field.
 * - `square`: both sides alike.
 * - `chunks`: the roads run along the borders of chunks, so other blueprints on the chunk grid fit beside the field.
 */
export type BlockShape = 'dense' | 'square' | 'chunks';
export const BLOCK_SHAPES: readonly BlockShape[] = ['dense', 'square', 'chunks'];

const CHUNK = 32;
/** Whether all roads of a field with blocks of this size can run along the borders of chunks. */
export const isOnChunks = ({ pitch, height }: BlockSize): boolean => pitch % CHUNK === 0 && height % CHUNK === 0;
/** Grid of the game for such a field; `middle` is the middle of one of its junctions in the blueprint. */
export const chunkGrid = (middle: { readonly tx: number; readonly ty: number }) => {
  const place = (at: number) => (CHUNK - (at % CHUNK)) % CHUNK;
  return { width: CHUNK, height: CHUNK, absolute: true, positionRelativeToGrid: { tx: place(middle.tx), ty: place(middle.ty) } } as const;
};

type Sides = readonly (readonly [pitch: number, height: number])[];

/** Sizes of a block by their area. Those between them and wider ones gave no smaller field in the size scan. */
const COMPACT: Sides = [[102, 68], [118, 60], [118, 68], [134, 60], [118, 72], [118, 76], [118, 80], [118, 88], [134, 80], [134, 88]];
/**
 * The same with overpasses: the ramps take 28 tiles of every row and the bends 8 of every column. Scan with 1/s of the logistic,
 * chemical and production science packs: other sizes from 118x68 to 174x76 were larger or had no room for four stops.
 */
const OVERPASS: Sides = [[142, 64], [158, 60], [126, 76], [158, 68], [142, 76], [142, 80], [158, 72], [158, 76], [158, 84]];
/**
 * Every road of a wide field takes four tiles more. Scan over 106 to 142 by 64 to 88 tiles with 1/s of the logistic, chemical,
 * military and production science packs and of processing units, and 5/s of the logistic one.
 */
const WIDE: Sides = [[122, 64], [126, 64], [122, 72], [138, 64], [126, 72], [122, 80], [138, 72], [138, 84], [138, 92]];
const WIDE_SHAPES = { dense: WIDE, square: [[100, 100], [104, 104], [112, 112]], chunks: [[128, 64], [128, 96]] } as const;

/**
 * The last three: scan with the same goals but 1/s, over 122 to 162 by 64 to 88 tiles and squares of 104 to 132.
 */
const SIZES: Readonly<Record<CrossingKind, Readonly<Record<BlockShape, Sides>>>> = {
  compact: { dense: COMPACT, square: [[100, 100]], chunks: [[128, 64], [128, 96]] },
  overpass: { dense: OVERPASS, square: [[112, 112], [116, 116], [124, 124]], chunks: [[128, 96], [160, 96]] },
  wide: WIDE_SHAPES,
  'wide-tight': WIDE_SHAPES,
  boulevard: { dense: [[126, 68], [134, 68], [126, 76], [142, 68], [130, 76], [134, 80], [142, 84]], square: [[104, 104], [108, 108], [116, 116]], chunks: [[128, 64], [128, 96]] },
  plaza: { dense: [[130, 72], [134, 72], [146, 72], [134, 80], [150, 72], [146, 80], [142, 84]], square: [[108, 108], [112, 112], [116, 116]], chunks: [[128, 96], [160, 96]] },
  'overpass-wide': { dense: [[146, 68], [162, 68], [162, 72], [146, 80], [154, 84], [162, 80], [162, 88]], square: [[120, 120], [124, 124], [128, 128]], chunks: [[128, 96], [160, 96]] }
};

/** The sizes that the search of a field tries, by their area. */
export const blockSizes = (crossing: CrossingKind = 'compact', shape: BlockShape = 'dense'): readonly BlockSize[] => (
  SIZES[crossing][shape].map(([pitch, height]) => ({ pitch, height })));

/** A block with a siding for more stops than any size of the search has: for the few products of six ingredients. */
export const roomyBlockSize = (crossing: CrossingKind = 'compact'): BlockSize => {
  const { pitch, height } = sparseBlockSize(crossing);
  return { pitch: pitch + CHUNK, height };
};

/**
 * One size for a field with a block for every outside stop and for workshops that are given one by one. The roads between two overpasses
 * are as long as those of blocks of 100x100 on the ground.
 */
export function sparseBlockSize(crossing: CrossingKind = 'compact', shape: BlockShape = 'dense'): BlockSize {
  if (shape === 'chunks') return { pitch: 128, height: 96 };
  if (shape === 'square') return blockSizes(crossing, shape)[crossing === 'compact' ? 0 : 1]!;
  const { half: { lane }, isElevated } = crossingSpec(crossing);
  // What the road takes more than one with four tiles between its tracks.
  const wider = 2 * lane - 6;
  return isElevated ? { pitch: 128 + wider, height: 108 + wider } : { pitch: 100 + wider, height: 100 + wider };
}
