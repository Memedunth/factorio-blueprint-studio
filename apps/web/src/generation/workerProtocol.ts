import type { BlueprintMetrics, ModuleBuild } from '@fbs/engine';
import type { ExportArtifact, ProductionIntent } from '@fbs/ir';
import type { PlannerId } from './planner';
import type { GenerationProgress, GenerationResult } from './types';

export interface WorkerRequest {
  id: number;
  intent: ProductionIntent;
  /** Without the field, `linear`. */
  planner?: PlannerId;
}

/** A request to warm up a new Worker (`warmUp`) while there are no requests. */
export interface WarmupRequest {
  warmup: true;
}

/** A replication module for a separate Worker (`ModulePool`): a `1/copies` share of the `intent` request. */
export interface ModuleTask {
  /** Number of the replication rung in the generation Worker: answers of the previous rung are discarded. */
  rung: number;
  copies: number;
  intent: ProductionIntent;
  planner: PlannerId;
}

/** Modules the rung may need, most likely first (the list replaces the previous one), or the end of the rung. */
export type ModuleWish = Omit<ModuleTask, 'copies'> & { copies: readonly number[] } | { rung: number; released: true };

/** A ready module; without `build` it was not built, and the generation Worker builds it itself. */
export interface ModuleAnswer {
  rung: number;
  copies: number;
  build?: ModuleBuild;
}

/** Sign of life of the Worker building this module. */
export type ModuleSign = Pick<ModuleAnswer, 'rung' | 'copies'>;

/**
 * Everything the page sends to `engine.worker.ts`: the same file generates blueprints, warms up and builds separate modules.
 * The Worker sends `lost` to itself: a message arrived that could not be read (`messageerror`).
 */
export type EngineMessage =
  | WorkerRequest | WarmupRequest | { module: ModuleTask } | { answer: ModuleAnswer } | { alive: ModuleSign } | { lost: true };

/**
 * Answers to `{ module }`: `started` at once (the Worker loaded), `alive` from time to time while working, `built` when
 * the module is ready or failed.
 */
export type ModuleResponse = { started: number } | { alive: number } | { built: ModuleAnswer };

/**
 * The Worker's answer: generation progress, preliminary blueprint and required modules (any number of times), then exactly
 * one result. `metrics` are the metrics of a single base-game factory (`drawingMetrics`), so the page does not compute them.
 */
export type WorkerResponse =
  | { id: number; progress: GenerationProgress }
  | { id: number; preliminary: ExportArtifact; metrics?: BlueprintMetrics }
  | { id: number; modules: ModuleWish }
  | { id: number; result: GenerationResult; metrics?: BlueprintMetrics };

/** The only answer to `WarmupRequest`; `false` — the Rust kernels did not load, so this Worker is slower than an ordinary one. */
export interface WarmupResponse {
  warmed: boolean;
}
