import type { IGameDataCatalog, IValidationRule, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { RAIL_UNITS_PER_TILE, type RailBlocks, type RailPort } from '../railway/blocks.js';
import { proveNoDeadlock, type NetworkDeadlockProof } from '../railway/networkDeadlock.js';
import { analyseRailTraffic, type RailStops, type RailTrafficFinding } from '../railway/trafficAnalysis.js';
import type { RailTrafficKernel } from '../railway/trafficKernel.js';

export interface RailSignallingRequest {
  readonly ports: readonly RailPort[];
  /** Ways that must exist. The signals are checked on every way that the track allows, listed or not. */
  readonly routes?: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  /** Length of the longest train in tiles. */
  readonly trainTiles: number;
  /** Free track that the surroundings guarantee behind every exit up to the next signal. Without it the length is not checked. */
  readonly freeTilesBehindExits?: number;
  /** Trains allowed at the same time between the entries and the exits. Without it any possible deadlock is an error. */
  readonly maxTrains?: number;
  /**
   * Trains of a network and the start ports of their stops, for the proof by station tracks (`proveNoDeadlock`). With a proof
   * the number of trains has no limit; without one `maxTrains` counts as before.
   */
  readonly stationTrains?: {
    readonly stations: ReadonlyMap<string, RailPort>;
    readonly trains: readonly (readonly string[])[];
    /** Gets the proof, also one that failed: its tracks say where there are too many trains. */
    readonly onProof?: (proof: NetworkDeadlockProof) => void;
  };
  readonly kernel?: RailTrafficKernel;
}

function describe({ code, from, to }: RailTrafficFinding): string {
  switch (code) {
    case 'PORT_OFF_TRACK': return `No track ends at port ${from} in its direction`;
    case 'UNKNOWN_PORT': return `Route ${from} -> ${to} names a port that does not exist`;
    case 'NO_PATH': return `Route ${from} -> ${to} has no track that the signals allow`;
    case 'NO_WAY': return `Entry ${from} leads to no exit`;
    case 'NO_SIGNAL': return `A train from ${from} gets through without any signal`;
    case 'EXIT_CHAIN': return `The last signal before ${to} is a chain signal, so it does not keep trains on the free part of their way`;
    case 'SHARED_APPROACH': return `Others use the block where trains from ${from} wait for their first signal`;
    case 'SHARED_EXIT': return `Others use the block behind the last signal before ${to}, where trains may come to rest`;
    case 'TOO_COMPLEX': return 'The track has too many ways or stopping places to check them all';
  }
}

/** Why the proof does not replace the limit on trains: at most this many reasons in one message. */
const DOUBTS_SHOWN = 3;
function describeDoubts(proof: NetworkDeadlockProof | undefined): string {
  if (!proof || proof.proven) return '';
  const more = proof.doubts.length - DOUBTS_SHOWN;
  return `. No proof by station tracks: ${proof.doubts.slice(0, DOUBTS_SHOWN).join('; ')}${more > 0 ? `; and ${more} more` : ''}`;
}

/**
 * Signals of a junction or a network for trains up to a given length: every way has signals, no train waits where others
 * cross, no set of trains can block itself, no train meets its own side. The blocks are those of the game. The limits of
 * the check are listed at `analyseRailTraffic`; above all the track behind the exits has to clear sooner or later.
 */
export class RailSignallingRule implements IValidationRule {
  readonly code = 'RAIL_SIGNALLING';

  constructor(private readonly request: RailSignallingRequest) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const { ports, routes, trainTiles, freeTilesBehindExits, maxTrains, kernel } = this.request;
    let proof: NetworkDeadlockProof | undefined;
    const report = analyseRailTraffic(bp.rails ?? [], ports, trainTiles, catalog, {
      routes, kernel, excludesDeadlock: (blocks, stops) => {
        proof = this.prove(bp, blocks, stops);
        return proof?.proven ?? false;
      }
    });
    const found = new Map<string, ValidationIssue>();
    const fail = (code: string, message: string) => found.set(message, { code: `RAIL_${code}`, message, severity: 'error', blockId: bp.id, entityIds: [] });
    for (const finding of report.issues) fail(finding.code, finding.code === 'TOO_COMPLEX' ? describe(finding) + describeDoubts(proof) : describe(finding));
    for (const { tx, ty } of report.stopsAcross) fail('STOP_ACROSS', `A train that waits at (${tx}, ${ty}) stands across the way of others`);
    for (const { x2, y2 } of report.selfCollisions) fail('SHORT_LOOP', `A train of ${trainTiles} tiles meets its own side at (${x2 / 2}, ${y2 / 2})`);
    for (const { port, freeTiles } of report.exits) {
      if (freeTilesBehindExits !== undefined && freeTiles > freeTilesBehindExits) {
        fail('EXIT_SHORT', `Behind ${port} a train of ${trainTiles} tiles needs ${freeTiles} free tiles, only ${freeTilesBehindExits} are guaranteed`);
      }
    }
    const { deadlock } = report;
    if (deadlock && (maxTrains === undefined || maxTrains >= deadlock.trains)) {
      const where = deadlock.stops.map(({ tx, ty }) => `(${tx}, ${ty})`).join(', ') || 'unknown places, the search reached its limit';
      fail('DEADLOCK', `${deadlock.trains} trains can block each other for ever at ${where}${describeDoubts(proof)}`);
    }
    return [...found.values()];
  }

  private prove(bp: SpatialBlueprintIR, blocks: RailBlocks, stops: RailStops): NetworkDeadlockProof | undefined {
    const { stationTrains, trainTiles, maxTrains } = this.request;
    if (!stationTrains) return undefined;
    const { stations, trains, onProof } = stationTrains;
    const proof = proveNoDeadlock(blocks, stops, Math.ceil(trainTiles * RAIL_UNITS_PER_TILE), stations, trains);
    const doubts = [...proof.doubts];
    // The proof counts trains by name, so every train must be listed and a name must mean one stop.
    if (maxTrains !== undefined && maxTrains > trains.length) doubts.unshift(`only ${trains.length} of ${maxTrains} trains have a schedule`);
    for (const name of [...stations.keys()].sort()) {
      const count = bp.entities.filter(({ station }) => station === name).length;
      if (count !== 1) doubts.unshift(`${count} stops are named ${name}`);
    }
    const checked = { ...proof, doubts, proven: !doubts.length };
    onProof?.(checked);
    return checked;
  }
}
