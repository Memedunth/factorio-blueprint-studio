import type { BlueprintQualityReport, ExportArtifact, IGameDataCatalog, PipelineTrace, ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { withSurplusRecycler } from '../assemblers/surplusTail.js';
import type { BlueprintCodec } from '../codec/blueprintCodec.js';
import { namedArtifact } from '../naming/artifactNames.js';
import { evaluateBlueprintQuality } from '../blueprintQualityEvaluator.js';
import { productionTargets } from '../solvers/productionTargets.js';
import { burnsSpoilableFuel, freshnessIssues } from '../validators/freshnessRule.js';

/**
 * How many times bigger than the request a factory may be, in order of attempts. A scan of 196 Gleba targets at 0.1/s with
 * a red belt: by the model ×2…×5 rescues 15 targets that have no living factory at 0.1/s; for the rest a higher rate
 * does not help, and with a yellow belt it rescues none. A rate higher than one that already failed to compose is not tried.
 */
const RAISES = [2, 3, 5, 10];

export const rateRaisedIssueCode = 'RATE_RAISED_TO_LIVE';

interface RunResult { artifact: ExportArtifact; trace: PipelineTrace; quality: BlueprintQualityReport }

export interface LivingRateEngine<T extends RunResult> {
  run(intent: ProductionIntent): Promise<T>;
  /** A composition error (not a crash): there is nothing to try at a higher rate. */
  isRefusal(error: unknown): boolean;
  validate(bp: SpatialBlueprintIR): ValidationIssue[];
  codec: BlueprintCodec;
  /** The catalog researched by the player: without a recycler there is nothing to divert surplus with. */
  available: IGameDataCatalog;
  /** The catalog with which `run` counts the build cost: on the full Space Age catalog that count never finishes. */
  priced: IGameDataCatalog;
}

const amount = (rate: number) => String(Number(rate.toPrecision(6)));
const stops = (issues: readonly ValidationIssue[]) => issues.some(({ severity }) => severity === 'error');

/**
 * A single factory with spoilable fuel at the lowest rate at which it stays alive. A small Gleba factory composes and
 * passes validation but dies in game: mash, jelly and fuel age on the belts faster than they are taken. The judge is the
 * `freshnessIssues` model. A bigger factory makes surplus, and surplus standing on the output belt kills it just the same,
 * so there is a surplus recycler at the output (`withSurplusRecycler`). If there is no living factory, the request's
 * result stays as is: validation of the finished blueprint names its problem.
 *
 * The site does not call this yet: of 7 raised targets measured in game, 3 died although the model called them alive.
 */
export async function runAtLivingRate<T extends RunResult>(engine: LivingRateEngine<T>, intent: ProductionIntent, catalog: IGameDataCatalog): Promise<T> {
  const asked = await engine.run(intent);
  const single = (artifact: ExportArtifact) => (artifact.mode !== 'blueprint-book' && artifact.blocks.length === 1 ? artifact.blocks[0]! : undefined);
  const first = single(asked.artifact);
  if (!first || !burnsSpoilableFuel(first.spatial, catalog) || !stops(freshnessIssues(first.spatial, catalog))) return asked;
  const targets = productionTargets(intent);
  const tier = intent.options.beltTier;
  const belts = { belt: catalog.getBeltEntityId(tier), splitter: catalog.getSplitterEntityId(tier), underground: catalog.getUndergroundBeltEntityId(tier) };
  for (const factor of RAISES) {
    const more = { ...intent, targetItem: undefined, targetRate: undefined,
      targets: targets.map(({ itemId, ratePerSec }) => ({ itemId, ratePerSecond: Number((ratePerSec * factor).toPrecision(12)) })) } as ProductionIntent;
    let raised: T;
    try {
      raised = await engine.run(more);
    } catch (error) {
      if (engine.isRefusal(error)) return asked;
      throw error;
    }
    const block = single(raised.artifact);
    if (!block) return asked;
    const spatial = targets.reduce<SpatialBlueprintIR | undefined>((bp, { itemId }) => bp && withSurplusRecycler(bp, itemId, belts, engine.available), block.spatial);
    if (!spatial) return asked;
    if (stops(freshnessIssues(block.spatial, catalog))) continue;
    const issues = engine.validate(spatial);
    if (stops(issues)) continue;
    const blueprintString = engine.codec.encode(spatial, catalog);
    const list = (times: number) => targets.map(({ itemId, ratePerSec }) => `${amount(ratePerSec * times)}/s ${itemId}`).join(', ');
    const warning: ValidationIssue = {
      code: rateRaisedIssueCode, severity: 'warning', blockId: spatial.id,
      message: `A factory for ${list(1)} is expected to stop in the game: its spoilable items wait on the belts too long. This one makes ${list(factor)}: `
        + 'supply it for that rate and take what you need, the recycler at the output destroys the rest'
    };
    return {
      ...raised, artifact: namedArtifact({ ...raised.artifact, blueprintString, blocks: [{ ...block, spatial, blueprintString }] }, more),
      trace: { ...raised.trace, issues: [warning, ...raised.trace.issues] },
      quality: { ...raised.quality, factory: { ...raised.quality.factory,
        ...evaluateBlueprintQuality([spatial], engine.priced, { profile: intent.options.optimizationProfile ?? 'compact',
          totalOutputPerSec: targets.reduce((sum, { ratePerSec }) => sum + ratePerSec * factor, 0) }) } }
    };
  }
  return asked;
}
