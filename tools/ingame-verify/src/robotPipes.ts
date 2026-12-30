import type { JobPort, JobRobotChest, JobRobots, VerifyJob } from './job.js';
import type { ScenarioReport } from './report.js';

/**
 * Fluids and silos of robot factories. Kept apart from `job.ts` and `report.ts`: their bytes are part of the default
 * stand fingerprint (`standHash`) under which already proven rows are credited.
 */
export interface PipedRobots extends JobRobots {
  /** Pipe ends on the west edge: robots do not carry fluids. */
  readonly pipes?: ReadonlyArray<JobRobotChest & { readonly direction: 'in' | 'out' }>;
}

/** Adds pipe ports to the job: the stand feeds fluid into them without limit and takes it from output ones. */
export function withRobotPipes(job: VerifyJob, robots: PipedRobots | undefined, entityAt: (tx: number, ty: number) => string | undefined): VerifyJob {
  if (!robots?.pipes?.length) return job;
  const ports = robots.pipes.map(({ direction, tx, ty, itemId, ratePerSecond }, index): JobPort => {
    const entity = entityAt(tx, ty);
    if (!entity) throw new Error(`Pipe ${itemId} does not stand on tile (${tx}, ${ty})`);
    return {
      id: `pipe-${direction}-${index + 1}-${itemId}`, tx, ty, side: 'W', direction, resource: itemId, kind: 'fluid', ratePerSecond, entity,
      plannedSupply: undefined, linked: undefined, chest: undefined
    };
  });
  const [first, ...rest] = job.blueprints;
  return { ...job, blueprints: [{ ...first!, ports: [...first!.ports, ...ports] }, ...rest] };
}

const NO_CHEST = 'the robot factory has no output chest with planned output';

/** Rocket parts stay in the silo, so there is no output chest: the target measures output and gives the verdict. */
export function judgeKeptProduct(report: ScenarioReport, job: VerifyJob): ScenarioReport {
  const measured = new Set(job.blueprints.filter(({ robots, targets }) => robots && targets.length > 0).map(({ id }) => id));
  if (report.fatal || !measured.size) return report;
  const blueprints = report.blueprints.map((blueprint) => {
    if (!measured.has(blueprint.id)) return blueprint;
    const buildProblems = blueprint.buildProblems.filter((problem) => problem !== NO_CHEST);
    return { ...blueprint, buildProblems, passed: buildProblems.length === 0 && blueprint.failures.length === 0 };
  });
  return { ...report, blueprints, passed: blueprints.length > 0 && blueprints.every(({ passed }) => passed) && !report.factoryFailures?.length && !report.settleFailures?.length };
}
