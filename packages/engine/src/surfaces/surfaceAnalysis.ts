import type { IGameDataCatalog, PipelineTrace, ProductionIntent, ValidationIssue } from '@fbs/ir';
import { withoutRequestWrappers } from '../constraints/constrainedCatalog.js';
import { productionTargets } from '../solvers/productionTargets.js';
import { SurfaceCatalog, surfaceCatalogFor, surfaceShortfallMessage } from './surfaceCatalog.js';
import type { SurfaceShortfall } from './surfaceScope.js';

/**
 * Typed diagnostics of the request surface. The code and level are in `surfaceIssue`; the engine puts English text with
 * the same IDs into `PipelineTrace`.
 */
export type SurfaceDiagnostic =
  /** The catalog does not know the surface `surfaceId`. */
  | { kind: 'unknown-surface'; surfaceId: string; known: string[] }
  /** A target cannot be produced on the surface: the shortest list of raw materials, recipes and machines missing here. */
  | ({ kind: 'target-unreachable'; itemId: string; surfaceId: string } & SurfaceShortfall);

const codes: Readonly<Record<SurfaceDiagnostic['kind'], string>> = {
  'unknown-surface': 'SURFACE_UNKNOWN',
  'target-unreachable': 'SURFACE_TARGET_UNREACHABLE'
};

/** Diagnostic codes of the request surface (without the blueprint rule `SURFACE_CONDITION`). */
export const surfaceIssueCodes: readonly string[] = Object.values(codes);

export function surfaceIssue(diagnostic: SurfaceDiagnostic): ValidationIssue {
  const message = diagnostic.kind === 'unknown-surface'
    ? `Unknown surface ${diagnostic.surfaceId}${diagnostic.known.length ? `; the catalog has ${diagnostic.known.join(', ')}` : ': the catalog has no surfaces'}`
    : surfaceShortfallMessage(diagnostic.itemId, diagnostic.surfaceId, diagnostic);
  return { code: codes[diagnostic.kind], severity: 'error', message };
}

export interface SurfaceAnalysis {
  /** The catalog for the engine: only what is allowed on the surface; `undefined` if the surface is unknown. */
  readonly catalog: SurfaceCatalog | undefined;
  readonly diagnostics: readonly SurfaceDiagnostic[];
  /** There is an error: there is nothing to build. */
  readonly blocked: boolean;
  /** The trace for `BlueprintValidationError` when there is nothing to build. */
  blockedTrace(): PipelineTrace;
}

/**
 * The request surface: the engine catalog and diagnostics before the calculation. `undefined` means a request without
 * `options.surfaceId`, and the engine works with the catalog as is (default blueprints are byte-for-byte the same).
 * Player constraints are applied on top of the surface catalog.
 */
export function analyzeSurface(intent: ProductionIntent, catalog: IGameDataCatalog): SurfaceAnalysis | undefined {
  const surfaceId = intent.options.surfaceId;
  if (surfaceId === undefined) return undefined;
  const base = withoutRequestWrappers(catalog);
  const diagnostics: SurfaceDiagnostic[] = [];
  let scoped: SurfaceCatalog | undefined;
  if (!base.getSurface?.(surfaceId)) {
    diagnostics.push({ kind: 'unknown-surface', surfaceId, known: (base.listSurfaces?.() ?? []).map(({ id }) => id) });
  } else {
    scoped = surfaceCatalogFor(intent, base) as SurfaceCatalog;
    const seen = new Set<string>();
    for (const { itemId, ratePerSec } of productionTargets(intent)) {
      if (!(ratePerSec > 0) || seen.has(itemId) || scoped.scope.isProducible(itemId)) continue;
      seen.add(itemId);
      diagnostics.push({ kind: 'target-unreachable', itemId, surfaceId, ...scoped.scope.shortfall(itemId) });
    }
  }
  const issues = diagnostics.map(surfaceIssue);
  return {
    catalog: scoped,
    diagnostics,
    blocked: issues.length > 0,
    blockedTrace: () => ({
      graph: { nodes: [], edges: [], rawInputs: [] }, plan: { blocks: [], links: [] }, selectedStamps: {}, issues, timingsMs: {}
    })
  };
}
