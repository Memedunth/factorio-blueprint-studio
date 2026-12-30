import type { FloorBound } from '@fbs/engine';
import type { FactoryPlanIR, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { GameDataId } from '../catalog/gameDataId';

/**
 * Flow of the right and left lane of every belt tile in steady state, items per second,
 * keyed by `tx,ty` — this is how the engine's `LaneFlowValidationRule.laneLoads` returns them.
 */
export type LaneLoads = ReadonlyMap<string, readonly [number, number]>;

export interface LaneLoadsResult {
  loads: LaneLoads;
  /** How long the computation took in the worker (without transferring the blueprint). */
  elapsedMs: number;
}

/**
 * A narrow port for analysing a finished blueprint for the interface, like `BlueprintGenerator` for generation.
 * Components do not know who computes: a Web Worker, the same thread (tests) or later a server.
 * Cancellation is via `AbortSignal`: the promise rejects with a `DOMException` named `AbortError`.
 */
export interface AnalysisOptions {
  signal?: AbortSignal;
  /** Data set of the blueprint; without the field, the base game. */
  gameData?: GameDataId;
}

export interface BlueprintAnalyzer {
  laneLoads(blueprint: SpatialBlueprintIR, options?: AnalysisOptions): Promise<LaneLoadsResult>;
  /** Whether spoilable items reach the machines (the engine's `freshnessIssues`); several seconds on a large blueprint. */
  freshness(blueprint: SpatialBlueprintIR, options?: AnalysisOptions): Promise<readonly ValidationIssue[]>;
  /** Lower bound of area from the blueprint's plan (the engine's `floorTiles`). The beacon zone search takes up to several seconds. */
  areaFloor(plan: FactoryPlanIR, options?: AnalysisOptions): Promise<FloorBound>;
  dispose?(): void;
}
