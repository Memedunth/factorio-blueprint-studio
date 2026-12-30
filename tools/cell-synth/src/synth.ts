import { computeCellFacts, createDefaultStampRegistry, createStampValidation, renderGridToAscii, CellRowStamp } from '@fbs/engine';
import type { CellDefinition, CellLibrary } from '@fbs/engine';
import type { BlockSpec, IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { probeBlock } from './probe.js';
import { searchCells } from './search.js';
import type { SearchOptions } from './search.js';

export interface CellClass {
  id: string;
  label: string;
  intent: ProductionIntent;
  product: string;
  arms: string[];
  pole: string;
  beacon?: string;
  extraOutputArms?: number;
  extraMachines?: number;
  requireMixed?: boolean;
  gaps: number[];
  periods: number[];
  machineRows: number[];
  nodeLimit: number;
}

export interface SynthResult {
  /** Area of the current stamp on the probe block (initial search limit). */
  currentArea: number;
  /** Area of the previous cell of the class if it still passes the checks (also an initial limit). */
  seedArea?: number;
  cell?: CellDefinition;
  block: BlockSpec;
  nodes: number;
  complete: boolean;
  candidates: number;
  rejected: Array<{ canonical: string; codes: string[]; details?: string[] }>;
  stages: Record<string, number>;
  poles: { calls: number; cached: number; nodes: number; truncated: number };
  rejects: Record<string, number>;
  ascii?: string;
}

/** Search of the class and the full validator over the candidates in objective function order. */
/**
 * The area given by the previous cell of the class from the library, if it still passes all checks (with the facts of the
 * current catalog, the port limit and the full validator). It is a feasible solution, so an honest initial search limit.
 */
function seedArea(catalog: IGameDataCatalog, spec: CellClass, block: BlockSpec, previous?: CellDefinition): number | undefined {
  if (!previous) return undefined;
  const facts = computeCellFacts(catalog, previous.signature.machineId, previous.signature.machineDir, previous.signature.beltTier,
    previous.facts.arms.map(({ id }) => id), previous.facts.pole.id, previous.facts.beacon?.id, previous.signature.fluidInputs ?? 0);
  const cell: CellDefinition = { ...previous, facts, extraMachines: spec.extraMachines ?? 0, pipes: previous.pipes ?? [] };
  try {
    const spatial = new CellRowStamp({ schema: 1, catalogVersion: catalog.version, cells: [cell] }).build(block, { catalog, intent: spec.intent });
    const errors = createStampValidation().run({ ...spatial, production: block.nodes }, catalog).filter(({ severity }) => severity === 'error');
    return errors.length === 0 ? spatial.width * spatial.height : undefined;
  } catch {
    return undefined;
  }
}

export async function synthesizeClass(
  catalog: IGameDataCatalog, spec: CellClass, overrides: Partial<SearchOptions> = {}, previous?: CellDefinition
): Promise<SynthResult> {
  const block = await probeBlock(catalog, spec.intent, spec.product);
  // The current stamp on the same block sets the initial limit: the cell must be no bigger.
  const current = createDefaultStampRegistry().select(block, { catalog, intent: spec.intent }).spatial;
  const seed = seedArea(catalog, spec, block, previous);
  const options: SearchOptions = {
    initialBoundArea: Math.min(current.width * current.height, seed ?? Infinity),
    beltTier: spec.intent.options.beltTier, armIds: spec.arms, poleId: spec.pole, ...(spec.beacon && { beaconId: spec.beacon }),
    ...(spec.extraOutputArms && { extraOutputArms: spec.extraOutputArms }),
    ...(spec.extraMachines && { extraMachines: spec.extraMachines }),
    ...(spec.requireMixed && { requireMixed: spec.requireMixed }),
    nodeLimit: spec.nodeLimit,
    gaps: spec.gaps, periods: spec.periods, machineRows: spec.machineRows, keep: 30, ...overrides
  };
  const search = searchCells(catalog, block, options, spec.id);
  const rejected: SynthResult['rejected'] = [];
  let lastErrors: string[] = [];
  const validation = createStampValidation();
  const ctx = { catalog, intent: spec.intent };
  for (const { cell } of search.candidates) {
    const stamp = new CellRowStamp({ schema: 1, catalogVersion: catalog.version, cells: [cell] });
    let codes: string[];
    let spatial;
    try {
      spatial = { ...stamp.build(block, ctx), production: block.nodes };
      const errors = validation.run(spatial, catalog).filter(({ severity }) => severity === 'error');
      codes = errors.map(({ code }) => code);
      if (errors.length) lastErrors = errors.slice(0, 6).map(({ code, message, tile }) => `${code}${tile ? `@${tile.tx},${tile.ty}` : ''}: ${message}`);
    } catch (error) {
      codes = [error instanceof Error ? error.message : String(error)];
    }
    if (codes.length > 0) {
      rejected.push({ canonical: cell.objective.canonical, codes: [...new Set(codes)].sort(), details: lastErrors });
      continue;
    }
    const tilesPerMachine = (area: number) => area / cell.objective.probeMachines;
    const complete = search.complete && search.poles.truncated === 0;
    cell.search = {
      complete, nodes: search.nodes, nodeLimit: options.nodeLimit,
      bestBoundTilesPerMachine: complete ? cell.objective.tilesPerMachine : Math.min(tilesPerMachine(search.bestBoundArea), cell.objective.tilesPerMachine),
      candidates: search.checked, rejectedByValidation: rejected.length,
      poleSubproblems: { calls: search.poles.calls, nodes: search.poles.nodes, truncated: search.poles.truncated }
    };
    return {
      cell, block, currentArea: current.width * current.height, ...(seed !== undefined && { seedArea: seed }), nodes: search.nodes, complete: search.complete, candidates: search.checked, rejected, stages: search.stages, poles: search.poles, rejects: search.rejects,
      ascii: spatial && renderGridToAscii(spatial, catalog)
    };
  }
  return { block, currentArea: current.width * current.height, nodes: search.nodes, complete: search.complete, candidates: search.checked, rejected, stages: search.stages, poles: search.poles, rejects: search.rejects };
}

/** Replaces the cell of the class in the library, keeps the rest. */
export function withCell(library: CellLibrary, cell: CellDefinition, catalogVersion: string): CellLibrary {
  return { schema: 1, catalogVersion, cells: [...library.cells.filter(({ id }) => id !== cell.id), cell] };
}
