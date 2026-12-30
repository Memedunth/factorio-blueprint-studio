import type { IGameDataCatalog } from '@fbs/ir';
import { assembleRailJunction, rotateRailJunction, type RailJunctionDesign, type RailJunctionModule } from './junction.js';
import { RAIL_JUNCTION_DESIGNS } from './junctionDesigns.js';
import type { RailDriveSide, RailJunctionKind } from './junctionTrack.js';

/** Flow measured in Factorio for one train and one traffic set. */
export interface JunctionMeasurement {
  /** Locomotives in front, wagons, locomotives behind: `2-4`, `1-2`. */
  readonly train: string;
  readonly fuel: string;
  /** 1 — even, 2 — 45 % straight, 45 % across the opposite track, 10 % near turns, 3 — 90 % across, 5 % each other. */
  readonly set: 1 | 2 | 3;
  /** Trains per minute through the whole junction when trains press on every entry. */
  readonly trainsPerMinute: number;
  /** The same for the entry that got the least. Conflicting streams do not share a junction evenly. */
  readonly slowestEntry: number;
  /** `false`: no queue formed, so the line in front of the junction sets the number and the junction may carry more. */
  readonly queued: boolean;
  readonly minutes: number;
}

export interface VerifiedJunction {
  readonly design: RailJunctionDesign;
  readonly factorioVersion: string;
  readonly width: number;
  readonly height: number;
  readonly measurements: readonly JunctionMeasurement[];
  /** Minutes of the longest run under full load with even traffic and without a deadlock. */
  readonly provenMinutes: number;
}

export interface JunctionQuery {
  readonly kind: RailJunctionKind;
  readonly drive: RailDriveSide;
  readonly rotation?: 0 | 1 | 2 | 3;
}

/** Junctions that passed the in-game stand. Every entry is built from parameters, no blueprint text is stored. */
export function listVerifiedJunctions(): readonly VerifiedJunction[] {
  return RAIL_JUNCTION_DESIGNS;
}

/** Builds a verified junction. Throws for a combination that the library does not have. */
export function buildRailJunction(catalog: IGameDataCatalog, { kind, drive, rotation = 0 }: JunctionQuery): RailJunctionModule {
  const entry = RAIL_JUNCTION_DESIGNS.find(({ design }) => design.kind === kind && design.drive === drive);
  if (!entry) throw new Error(`No verified junction: ${kind}, ${drive}-hand running`);
  return rotateRailJunction(assembleRailJunction(catalog, entry.design), catalog, rotation);
}
