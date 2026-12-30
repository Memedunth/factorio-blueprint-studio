import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VanillaCatalog } from '@fbs/data';
import {
  analyzeCell, BlueprintCodec, buildCellBlock, buildCellMargin, cellFactsOf, cellPorts, CellRowStamp, computeBlueprintMetrics,
  createStampValidation
} from '@fbs/engine';
import type { CellDefinition } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { loadClasses, prepareClass } from './engine.js';

/**
 * Check of foundry artifacts with the same engine code: `analyzeCell`, margins and ports (`buildCellMargin`,
 * `cellPorts`), `buildCellBlock`, the full `ValidationPipeline` on the probe block and the codec round-trip. Any
 * difference between what the foundry wrote and what the engine computes is a defect of the foundry model, not of the
 * engine.
 *
 * `npx vite-node tools/foundry/oracle/src/verify.ts [file…]`: without arguments checks all `artifacts/*.json`.
 */

export const artifactsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../artifacts');

export interface Provenance {
  modelVersion: string;
  solver: string;
  status: 'optimal' | 'feasible' | 'infeasible' | 'unknown';
  lowerBoundArea: number | null;
  stand: string;
  seconds: number;
  search: { modelErrors: number };
}

export type Artifact = (CellDefinition & { provenance: Provenance }) | { id: string; kind: 'no-cell'; provenance: Provenance };

export interface Verdict {
  file: string;
  id: string;
  kind: 'cell' | 'no-cell';
  problems: string[];
  area?: number;
}

export function listArtifacts(dir = artifactsDir): string[] {
  return readdirSync(dir).filter((name) => name.endsWith('.json')).sort().map((name) => path.join(dir, name));
}

const json = (value: unknown) => JSON.stringify(value);

export async function verifyArtifact(catalog: IGameDataCatalog, file: string): Promise<Verdict> {
  const artifact = JSON.parse(readFileSync(file, 'utf8')) as Artifact;
  const problems: string[] = [];
  const name = path.basename(file);
  const { provenance } = artifact;
  if (!provenance?.modelVersion || !provenance.solver || !provenance.status || provenance.stand === undefined) {
    problems.push('provenance: no model version, solver, status or stand field');
  }
  if (provenance && provenance.search?.modelErrors !== 0) problems.push(`provenance: model defects during the search ${provenance.search?.modelErrors}`);
  if ('kind' in artifact) {
    if (!['infeasible', 'unknown'].includes(provenance.status)) problems.push(`no-cell with status ${provenance.status}`);
    return { file: name, id: artifact.id, kind: 'no-cell', problems };
  }
  const cell: CellDefinition = artifact;
  if (!['optimal', 'feasible'].includes(provenance.status)) problems.push(`cell with status ${provenance.status}`);
  if (provenance.status === 'feasible' && (provenance.lowerBoundArea === null || provenance.lowerBoundArea > cell.objective.area)) {
    problems.push('feasible without a lower bound no greater than the area');
  }
  if (provenance.status === 'optimal' && provenance.lowerBoundArea !== cell.objective.area) problems.push('optimal: the lower bound does not equal the area');

  const spec = loadClasses().find(({ id }) => id === cell.id);
  if (!spec) return { file: name, id: cell.id, kind: 'cell', problems: [...problems, `no class ${cell.id}`] };
  if (json(cellFactsOf(cell, catalog)) !== json(cell.facts)) problems.push('catalog facts have changed');

  // The engine's cheap check at the rates at which the cell was found.
  const analysis = analyzeCell(cell, catalog);
  for (const issue of analysis.issues) problems.push(`analyzeCell ${issue.code}: ${issue.message}`);
  if (analysis.maxMachinesPerRow < 1) problems.push('analyzeCell: maxMachinesPerRow < 1');

  // Margins and ports derive from the body and belts: the engine must give the same ones.
  const left = buildCellMargin(cell.belts, cell.height, 'left', cell.pipes);
  const right = buildCellMargin(cell.belts, cell.height, 'right', cell.pipes);
  if (json(left) !== json(cell.left) || json(right) !== json(cell.right)) problems.push('head and tail margins differ from what buildCellMargin gives');
  if (json(cellPorts(cell, analysis.loads)) !== json(cell.ports)) problems.push('ports differ from what cellPorts gives');

  // Probe block with the same number of machines: area, size and ports as in the cell objective.
  const prepared = await prepareClass(catalog, spec);
  const node = prepared.block.nodes[0]!;
  const built = buildCellBlock(cell, catalog, {
    id: prepared.block.id, label: prepared.block.label, machineCount: cell.objective.probeMachines, ceilMachineCount: node.ceilMachineCount,
    recipeId: node.recipeId, slots: prepared.slots, maxMachinesPerRow: analysis.maxMachinesPerRow
  });
  for (const issue of built.issues) problems.push(`buildCellBlock ${issue.code}: ${issue.message}`);
  const metrics = computeBlueprintMetrics(built.blueprint, catalog);
  const objective = cell.objective;
  const area = built.blueprint.width * built.blueprint.height;
  if (area !== objective.area || built.blueprint.width !== objective.width || built.blueprint.height !== objective.height) {
    problems.push(`block area ${built.blueprint.width}×${built.blueprint.height} = ${area}, in the objective ${objective.width}×${objective.height} = ${objective.area}`);
  }
  if (built.blueprint.inputs.length + built.blueprint.outputs.length !== objective.ports) problems.push('number of ports differs from the objective');
  if (Math.abs(metrics.entityCount / objective.probeMachines - objective.entitiesPerMachine) > 1e-9) problems.push('number of entities differs from the objective');
  if (Math.abs(metrics.powerPoleCount / objective.probeMachines - objective.polesPerMachine) > 1e-9) problems.push('number of poles differs from the objective');

  // The full validator and codec on the block the stamp builds (as the cell library test).
  const stamp = new CellRowStamp({ schema: 1, catalogVersion: catalog.version, cells: [cell] });
  const ctx = { catalog, intent: spec.intent };
  if (stamp.score(prepared.block, ctx) <= 0) {
    problems.push('CellRowStamp does not take the probe block');
  } else {
    const spatial = { ...stamp.build(prepared.block, ctx), production: prepared.block.nodes };
    const errors = createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error');
    for (const error of errors) problems.push(`ValidationPipeline ${error.code}: ${error.message}`);
    if (spatial.width * spatial.height !== objective.area) problems.push(`the stamp builds ${spatial.width * spatial.height}, in the objective ${objective.area}`);
    const codec = new BlueprintCodec();
    const decoded = codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog);
    const shape = (entities: typeof spatial.entities) => entities.map(({ prototypeId, tx, ty, dir }) => `${prototypeId}@${tx},${ty}:${dir}`).sort();
    const minX = Math.min(...decoded.entities.map(({ tx }) => tx)) - Math.min(...spatial.entities.map(({ tx }) => tx));
    const minY = Math.min(...decoded.entities.map(({ ty }) => ty)) - Math.min(...spatial.entities.map(({ ty }) => ty));
    const shifted = decoded.entities.map((entity) => ({ ...entity, tx: entity.tx - minX, ty: entity.ty - minY }));
    if (json(shape(shifted)) !== json(shape(spatial.entities))) problems.push('codec round-trip changes the entities');
  }
  return { file: name, id: cell.id, kind: 'cell', problems, area };
}

export async function main(): Promise<void> {
  const files = process.argv.slice(2);
  const catalog = new VanillaCatalog();
  let failed = 0;
  for (const file of files.length ? files.map((f) => path.resolve(f)) : listArtifacts()) {
    const verdict = await verifyArtifact(catalog, file);
    const head = verdict.kind === 'cell' ? `area ${verdict.area}` : 'no cell (proof)';
    process.stdout.write(`${verdict.problems.length ? '✗' : '✓'} ${verdict.file}: ${head}\n`);
    for (const problem of verdict.problems) process.stdout.write(`    ${problem}\n`);
    if (verdict.problems.length) failed++;
  }
  if (failed) process.exitCode = 1;
}
