import type { BlueprintQualityReport, ExportArtifact, LayoutMode, PipelineTrace, ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { EngineProgress, FactoryGraphView } from '@fbs/engine';
import type { PlannerId } from './planner';

/** Generation progress from the engine: stage, composer step and fraction of work done (0…1, never decreases). */
export type GenerationProgress = EngineProgress;

/**
 * Why a fallback is shown instead of the chosen layout: `failed` — does not build, `slow` — did not fit the time limit,
 * `spoils` — built, but the freshness check says the factory will stop.
 */
export interface LayoutFallback {
  requested: LayoutMode;
  used: LayoutMode;
  reason: 'failed' | 'slow' | 'spoils';
  failure?: Pick<GenerationFailure, 'code' | 'message'>;
  /** Diagnostics of the chosen layout that the player can read. */
  issues?: readonly ValidationIssue[];
}

/** A run of exactly this blueprint on the in-game test stand, from the row library. */
export interface StandRun {
  itemId: string;
  /** Planned and measured rate, units per second. */
  planned: number;
  measured: number;
  /** Factorio version of the run. */
  game: string;
}

export interface GenerationSuccess {
  kind: 'success';
  artifact: ExportArtifact;
  trace: PipelineTrace;
  factoryGraph: FactoryGraphView;
  quality: BlueprintQualityReport;
  /** A leaner blueprint replaced it: the improver is not allowed more entities either, as the limit counts from the replaced one. */
  maxEntities?: number;
  /** The blueprint was built with a fallback layout (`LayoutFallbackGenerator`). */
  fallback?: LayoutFallback;
  /** Present only when the SHA-256 of the blueprint string is the one that was measured. */
  standRun?: StandRun;
}

/** Failure reason. The interface builds the human text in its own language; `message` is the raw engine text. */
export type GenerationFailureCode =
  | 'routing-budget' | 'routing-unreachable' | 'validation' | 'request' | 'constraints' | 'surface' | 'engine' | 'worker-start' | 'worker-crash';

export interface GenerationFailure {
  kind: 'failure';
  code: GenerationFailureCode;
  message?: string;
  trace?: PipelineTrace;
  layouts?: readonly SpatialBlueprintIR[];
  factoryGraph?: FactoryGraphView;
  /** Layouts the request was tried with when there were several: the chosen one is first. */
  triedLayouts?: readonly LayoutMode[];
}

export type GenerationResult = GenerationSuccess | GenerationFailure;

/**
 * Preliminary blueprint (`fastFirst`): the first valid blueprint the engine returns before the end of the composer's
 * ladder. The final result comes later and is byte-for-byte the same as without this mode.
 */
export interface GenerationPreliminary {
  kind: 'preliminary';
  artifact: ExportArtifact;
}

export interface GenerateOptions {
  signal?: AbortSignal;
  /** Generation progress; an implementation may not send it. */
  onProgress?: (progress: GenerationProgress) => void;
  /** The first valid blueprint before the final one; an implementation may not send it. */
  onPreliminary?: (artifact: ExportArtifact) => void;
  /** The chosen layout gave no answer, a fallback one is being built. */
  onLayoutFallback?: (fallback: LayoutFallback) => void;
  /** The blueprint is ready, checking whether spoilable items reach the machines in it. */
  onFreshnessCheck?: () => void;
  /** Production planner; without the field, `linear`. */
  planner?: PlannerId;
}

/**
 * A narrow generation port for the interface. Components do not know who executes the request: a Web Worker,
 * the same thread (tests) or, later, an HTTP server. Cancellation is via `AbortSignal`: the promise
 * rejects with a `DOMException` named `AbortError`.
 */
export interface BlueprintGenerator {
  generate(intent: ProductionIntent, options?: GenerateOptions): Promise<GenerationResult>;
  dispose?(): void;
}

export function abortError(): DOMException {
  return new DOMException('Generation cancelled', 'AbortError');
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}
