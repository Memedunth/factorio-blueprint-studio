import { CoverError } from '../../../../packages/engine/src/rows/workshopPlan.js';
import { WorkshopFingerprintError, WorkshopJoinError } from '../../../../packages/engine/src/rows/factory.js';

/**
 * Closed list of reasons for a gate miss. Each request of set H is a hit or a miss with one of these codes; `UNCODED` is
 * an unforeseen exception, the gate requires zero of them.
 */
export const MISS_REASONS = {
  LIMIT: 'workshop copy limit exceeded',
  NO_MODULE: 'no recorded factory, group or workshop makes the target with the recipes the request needs',
  CONFIG: 'belt tier, module preset, profile, explicit beacon density or a recipe machine/module/beacon loadout differs from every record',
  SOLVER: 'the production solver refused the request',
  MODEL_REJECT: 'buildRowProblem refused a workshop graph cleanly',
  MODEL_CRASH: 'the rows model threw an unexpected error (TypeError and the like)',
  FINGERPRINT: 'a rebuilt copy is not the recorded row problem (units, machines or nets differ)',
  ROUTE_INFEASIBLE: 'replaying a recorded placement gave an infeasible routing',
  TRUNK_TRACKS: 'no trunk within the 12-track limit',
  POLE: 'poles could not be placed',
  VALIDATION: 'the full validator reports error-level issues on the unscaled or the relabelled blueprint',
  COPY_MISMATCH: 'a placed copy differs from its recorded copy',
  ROUND_TRIP: 'codec round trip changed the entities',
  NONDETERMINISTIC: 'the blueprint SHA-256 differs between in-process runs or a fresh process',
  JOIN_UNSUPPORTED: 'composeFactory cannot express this join of copies (linkSlots: producer ports per consumer copy must match its recorded slots, feed them by side-loading, or split in chains of at most 3 ports)',
  LIMITER: 'a rate limiter of the trunk could not be placed (the engine strategy refuses such a factory)',
  LINK_UNSUPPORTED: 'a link between workshops of different records is impossible with the recorded workshops',
  UNCODED: 'an unexpected exception outside the coded cases'
} as const;

export type MissReason = keyof typeof MISS_REASONS;

/** Not a miss but a report mark: a copy below level 0.25 is built and measured. */
export const LOW_LEVEL = 0.25;

/** Report mark: a shape without a stand record, not a miss. */
export const NO_STAND = 'NO_STAND';

export class GateMiss extends Error {
  constructor(readonly reason: MissReason, readonly detail: string, readonly engineWork?: string) {
    super(`${reason}: ${detail}`);
  }
}

/** Engine exception → reason: classification by class and text, without guessing. */
export function classify(error: unknown, stage: 'problem' | 'compose' | 'emit'): GateMiss {
  if (error instanceof GateMiss) return error;
  if (error instanceof CoverError) return new GateMiss(error.reason, error.message);
  if (error instanceof WorkshopJoinError) return new GateMiss('JOIN_UNSUPPORTED', error.message);
  if (error instanceof WorkshopFingerprintError) return new GateMiss('FINGERPRINT', error.message);
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const name = error instanceof Error ? error.constructor.name : '';
  if (name === 'PoleError') return new GateMiss('POLE', text);
  if (/No trunk for .* within \d+ tracks/.test(text)) return new GateMiss('TRUNK_TRACKS', text);
  if (error instanceof TypeError) {
    // First frame in the engine row code: where exactly it failed (file and function), without line numbers so edits do not change the report.
    const frame = /at (?:Module\.)?(\S+) \([^)]*rows[\\/](\w+)\.ts/.exec(error.stack ?? '');
    const at = frame ? ` (in rows/${frame[2]}.ts ${frame[1]})` : '';
    return new GateMiss('MODEL_CRASH', `${text}${at}`);
  }
  if (stage === 'problem' || /Stored placement does not match|Cannot split wide net|No arm layout|No single-beacon|need more machines|makes .* of|Port plan of|links of|carries/.test(text)) return new GateMiss('MODEL_REJECT', text);
  if (name === 'EmitError') return new GateMiss('ROUTE_INFEASIBLE', text);
  return new GateMiss('UNCODED', text);
}
