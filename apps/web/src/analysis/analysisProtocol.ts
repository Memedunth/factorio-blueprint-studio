import type { FloorBound } from '@fbs/engine';
import type { FactoryPlanIR, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { GameDataId } from '../catalog/gameDataId';
import type { LaneLoadsResult } from './types';

/** What to compute: blueprint lane loads, whether spoilable items reach the machines in it, or the area lower bound of its plan. */
export type AnalysisTask =
  | { kind: 'lanes'; blueprint: SpatialBlueprintIR }
  | { kind: 'freshness'; blueprint: SpatialBlueprintIR }
  | { kind: 'floor'; plan: FactoryPlanIR };

/** `gameData` is the blueprint's data set; without the field, the base game (the Worker loads nothing). */
export type AnalysisRequest = { id: number; gameData?: GameDataId } & AnalysisTask;

export type AnalysisResponse =
  | { id: number; ok: true; result: LaneLoadsResult | FloorBound | readonly ValidationIssue[] }
  | { id: number; ok: false; message: string };
