import type { ImprovementTask } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import type { PlannerId } from '../generation/planner';
import type { DrawingLimits } from './drawingLimits';
import type { Improvement } from './types';

/** One variant for a Worker: the main thread holds the queue, time and best; the Worker remembers nothing between tasks. */
export interface ImproverRequest {
  intent: ProductionIntent;
  /** Without the field, `linear`. */
  planner?: PlannerId;
  task: ImprovementTask;
  /** Time left for improvement, ms: a long row search must stop earlier. */
  leftMs: number;
  limits?: DrawingLimits;
}

/**
 * Answer of an improver Worker: `ready` once, as soon as the module loaded, then exactly one answer per task, and before it
 * any number of intermediate `partial` blueprints: they remain even if time runs out mid-task.
 * Without `improvement` the variant was rejected or is no better than the known best; `error` is an engine step exception.
 */
export type ImproverResponse =
  | { ready: true }
  | { order: number; partial: Improvement }
  | { order: number; improvement?: Improvement; error?: string };
