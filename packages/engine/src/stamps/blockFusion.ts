import type { BuildContext, ProductionNode } from '@fbs/ir';
import { directInsertionGeometry } from './directInsertionCircuitStamp.js';
import { directInsertionPairGeometry, localProducerPairGeometry } from './directInsertionPairStamp.js';
import { localCableGeometry } from './localCableCircuitStamp.js';

/**
 * A rule for fusing two nodes into one block. It is declared by a stamp that can build the producer and the consumer
 * together (direct insertion, local cable). The segmenter only asks the rules and does not know which recipes are
 * involved.
 */
export interface BlockFusionRule {
  readonly id: string;
  /** Whether the stamp will build the whole flow from `producer` to `consumer` inside one block. */
  canFuse(producer: ProductionNode, consumer: ProductionNode, ctx: BuildContext): boolean;
  /** Legacy rules apply unconditionally in `SimpleSegmenter`; new ones are judged by the layout cost. */
  readonly legacy?: boolean;
  /** The minimum share of the producer's output that goes to one consumer (`1` or `0.8` by default). */
  readonly minShare?: number;
}

export const defaultBlockFusionRules: readonly BlockFusionRule[] = [
  {
    id: 'direct-insertion-circuit',
    legacy: true,
    // 3:2 direct insertion is designed for machines without modules.
    canFuse: (producer, consumer, ctx) => {
      const preset = ctx.intent.options.modulePreset;
      return (!preset || preset === 'none') && !!directInsertionGeometry(producer, consumer, ctx);
    }
  },
  {
    id: 'local-cable-circuit',
    legacy: true,
    canFuse: (producer, consumer, ctx) => !!localCableGeometry(producer, consumer, ctx)
  },
  {
    id: 'direct-insertion-pair',
    legacy: false,
    minShare: 0.8,
    canFuse: (producer, consumer, ctx) => !!directInsertionPairGeometry(producer, consumer, ctx)
  },
  {
    id: 'local-producer-pair',
    legacy: false,
    minShare: 0.8,
    canFuse: (producer, consumer, ctx) => !!localProducerPairGeometry(producer, consumer, ctx)
  }
];
