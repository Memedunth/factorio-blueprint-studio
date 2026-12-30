import type { ExportArtifact, PipelineTrace, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';

const cache = new WeakMap<SpatialBlueprintIR, readonly ValidationIssue[]>();

/** The check takes seconds, so its answer serves both the generator and the result panel. */
export const rememberFreshness = (blueprint: SpatialBlueprintIR, issues: readonly ValidationIssue[]): void => void cache.set(blueprint, issues);
export const knownFreshness = (blueprint: SpatialBlueprintIR): readonly ValidationIssue[] | undefined => cache.get(blueprint);

/**
 * The blueprint by which the freshness of the whole factory is judged: a single factory or the first one in a book of
 * identical factories (`FACTORY_SPLIT`), because each blueprint in it is a whole factory. A book of blocks that the
 * player connects has no such blueprint.
 */
export const wholeFactory = ({ mode, blocks }: ExportArtifact, trace?: PipelineTrace): SpatialBlueprintIR | undefined =>
  (blocks.length === 1 && (mode === 'compact-factory' || mode === 'main-bus')) || trace?.issues.some(({ code }) => code === 'FACTORY_SPLIT')
    ? blocks[0]?.spatial : undefined;

/** Whether the freshness check says the factory will stop; a "not checked" warning does not say that. */
export const stopsFromSpoilage = (issues: readonly ValidationIssue[]): boolean => issues.some(({ severity }) => severity === 'error');
