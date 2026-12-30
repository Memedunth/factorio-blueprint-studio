import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeCell, buildCellBlock, buildCellMargin, cellLibrary, cellPorts, cellRates, CellRowStamp,
  computeBlueprintMetrics, computeCellFacts, createDefaultStampRegistry, createStampValidation, EngineOrchestrator, fluidSlot,
  inputSlot, outputSlot, renderGridToAscii
} from '@fbs/engine';
import type { CellBelt, CellBeltContent, CellBlockSlots, CellDefinition, CellEntity, CellFacts, CellPipe } from '@fbs/engine';
import type { BlockSpec, CardinalDir, IGameDataCatalog, PortSpec, ProductionIntent } from '@fbs/ir';

/**
 * Foundry oracle: the same engine code (`analyzeCell`, `buildCellMargin`, `cellPorts`, `buildCellBlock`,
 * `ValidationPipeline`) with which the foundry checks CP-SAT model solutions and `verify.ts` checks artifacts.
 * The oracle searches nothing: it only computes what the engine computes for a finished cell.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '../../../..');
/** The class space is shared with the `tools/cell-synth` search. */
export const classesFile = path.join(repoRoot, 'tools/cell-synth/classes.json');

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
  gaps: number[];
  periods: number[];
  machineRows: number[];
  nodeLimit: number;
}

export function loadClasses(): CellClass[] {
  return JSON.parse(readFileSync(classesFile, 'utf8')) as CellClass[];
}

/** Probe block: the same `BlockSpec` the engine builds for a request in book mode (as `tools/cell-synth/src/probe.ts`). */
export async function probeBlock(catalog: IGameDataCatalog, intent: ProductionIntent, itemId: string): Promise<BlockSpec> {
  const { trace } = await new EngineOrchestrator().run(intent, catalog);
  const block = trace.plan.blocks.find((spec) => spec.nodes.length === 1
    && spec.nodes[0]!.outputs.some((output) => output.itemId === itemId));
  if (!block) throw new Error(`Probe intent has no single-recipe block producing ${itemId}`);
  return block;
}

export interface PreparedClass {
  spec: CellClass;
  block: BlockSpec;
  facts: CellFacts;
  slots: CellBlockSlots;
  inputs: PortSpec[];
  output: PortSpec;
  fluidInputs: number;
  beaconsPerMachine: number;
  currentArea: number;
}

/** Probe block, catalog facts and slot ports for a class. */
export async function prepareClass(catalog: IGameDataCatalog, spec: CellClass): Promise<PreparedClass> {
  const block = await probeBlock(catalog, spec.intent, spec.product);
  const node = block.nodes[0]!;
  const recipe = catalog.getRecipe(node.recipeId);
  const inputs = block.inputs.filter((port) => !port.isFluid)
    .sort((a, b) => b.ratePerSec - a.ratePerSec || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
  const outputs = block.outputs.filter((port) => !port.isFluid);
  if (outputs.length !== 1) throw new Error(`Block ${block.id} must have exactly one solid output`);
  const output = outputs[0]!;
  const fluidInputs = block.inputs.filter((port) => port.isFluid).length;
  const beaconsPerMachine = node.beaconCount ?? 0;
  const facts = computeCellFacts(catalog, node.machineId, 'N', spec.intent.options.beltTier, spec.arms, spec.pole,
    beaconsPerMachine > 0 ? spec.beacon : undefined, fluidInputs);
  const slots: CellBlockSlots = {
    ...Object.fromEntries(inputs.map((port, index) => [inputSlot(index), { port }])), [outputSlot]: { port: output },
    ...Object.fromEntries(recipe.ingredients.filter(({ isFluid }) => isFluid)
      .map(({ itemId }, index) => [fluidSlot(index), { port: block.inputs.find((port) => port.isFluid && port.itemId === itemId)! }]))
  };
  const current = createDefaultStampRegistry().select(block, { catalog, intent: spec.intent }).spatial;
  return { spec, block, facts, slots, inputs, output, fluidInputs, beaconsPerMachine, currentArea: current.width * current.height };
}

/** What the oracle gives the model: rates, catalog facts and limits that the engine checks. */
export function probeSummary(catalog: IGameDataCatalog, prepared: PreparedClass) {
  const { spec, block, facts, inputs, output } = prepared;
  const node = block.nodes[0]!;
  const recipe = catalog.getRecipe(node.recipeId);
  const ceil = node.ceilMachineCount;
  const extra = spec.extraMachines ?? 0;
  const library = cellLibrary.cells.find(({ id }) => id === spec.id);
  return {
    classId: spec.id,
    machineId: node.machineId,
    recipeId: node.recipeId,
    recipeCategory: recipe.category,
    burner: catalog.getEntity(node.machineId).energySourceType === 'burner',
    solidInputs: inputs.length,
    fluidInputs: prepared.fluidInputs,
    beaconsPerMachine: prepared.beaconsPerMachine,
    exactMachineCount: node.exactMachineCount,
    ceilMachineCount: ceil,
    extraMachines: extra,
    extraOutputArms: spec.extraOutputArms ?? 0,
    rates: Array.from({ length: extra + 1 }, (_, index) => {
      const machines = ceil + index;
      return { machines, ...cellRates(inputs, output, node.exactMachineCount, ceil, machines) };
    }),
    blockRates: { inputs: inputs.map(({ ratePerSec }) => ratePerSec), output: output.ratePerSec },
    facts,
    space: { gaps: spec.gaps, periods: spec.periods, machineRows: spec.machineRows, arms: spec.arms },
    currentArea: prepared.currentArea,
    library: library ? { objective: library.objective, search: library.search } : null,
    catalogVersion: catalog.version
  };
}

/** A cell without derived fields: the oracle computes them with the same engine code. */
export interface CellSkeleton {
  machines: number;
  stackText: string;
  height: number;
  machineRows: number[];
  period: { width: number; machines: number; gap: number };
  belts: CellBelt[];
  pipes: CellPipe[];
  body: CellEntity[];
}

export function contentText(content: CellBeltContent): string {
  return content.kind === 'out' ? 'o' : content.kind === 'single' ? content.slot
    : content.kind === 'mixed' ? `${content.slot}+o${content.inSide === 'north' ? 'S' : 'N'}` : `${content.north}/${content.south}`;
}

function entityOrder(a: CellEntity, b: CellEntity): number {
  return a.dy - b.dy || a.dx - b.dx || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);
}

/** Canonical string of a cell, the same format as in the search (`tools/cell-synth/src/search.ts`). */
export function canonicalOf(cell: Pick<CellDefinition, 'period' | 'belts' | 'body'>, stackText: string): string {
  const machines = cell.body.filter(({ kind, slot }) => kind === 'machine' && slot === 0).sort((a, b) => (a.row ?? 0) - (b.row ?? 0));
  const dirs = machines.map(({ dir }) => dir);
  return [
    stackText, `g${cell.period.gap}k${cell.period.machines}`, cell.belts.map((belt) => `${belt.dir}${contentText(belt.content)}`).join(','),
    `d${dirs.join('')}`,
    cell.body.map((e) => `${e.kind[0]}${e.prototypeId ?? ''}@${e.dx},${e.dy}${e.dir}`).join(';')
  ].join('|');
}

export interface Evaluation {
  /** Issues the engine raises on what the model promises: margins, cheap check, lanes. Any of them is a model defect. */
  modelIssues: string[];
  /** Issues of block assembly and the full validator: the model does not describe them, these are lazy constraints. */
  blockIssues: string[];
  validationErrors: string[];
  /** `false`: the full validator was not run (the foundry compares the objective first and validates only a better candidate). */
  validated?: boolean;
  maxMachinesPerRow: number;
  margins: { left: number; right: number } | null;
  cell?: CellDefinition;
  ascii?: string;
}

/** Builds a cell from a skeleton and runs it through the engine, as the search does (`synth.ts`, `search.ts`). */
export function evaluate(
  catalog: IGameDataCatalog, prepared: PreparedClass, skeleton: CellSkeleton, options: { validate?: boolean; ascii?: boolean } = {}
): Evaluation {
  const { spec, block, facts, slots, inputs, output } = prepared;
  const node = block.nodes[0]!;
  const recipe = catalog.getRecipe(node.recipeId);
  const modelIssues: string[] = [];
  const left = buildCellMargin(skeleton.belts, skeleton.height, 'left', skeleton.pipes);
  const right = buildCellMargin(skeleton.belts, skeleton.height, 'right', skeleton.pipes);
  if (!left || !right) {
    return { modelIssues: ['CELL_MARGIN'], blockIssues: [], validationErrors: [], maxMachinesPerRow: 0, margins: null };
  }
  const body = [...skeleton.body].sort(entityOrder);
  const rates = cellRates(inputs, output, node.exactMachineCount, node.ceilMachineCount, skeleton.machines);
  const cell: CellDefinition = {
    id: spec.id,
    signature: {
      machineId: node.machineId, machineDir: 'N', recipeCategory: recipe.category, solidInputs: inputs.length,
      fluidInputs: prepared.fluidInputs, solidOutputs: 1, beltTier: spec.intent.options.beltTier,
      beaconsPerMachine: prepared.beaconsPerMachine
    },
    facts,
    probeRates: { inputs: [...rates.inputs], output: rates.output },
    extraMachines: spec.extraMachines ?? 0,
    height: skeleton.height,
    machineRows: skeleton.machineRows,
    period: skeleton.period,
    belts: skeleton.belts,
    pipes: skeleton.pipes,
    body,
    left,
    right,
    ports: [],
    objective: {
      probeMachines: skeleton.machines, area: 0, width: 0, height: 0, tilesPerMachine: 0, bodyTilesPerMachine: 0, marginTiles: 0,
      entitiesPerMachine: 0, polesPerMachine: 0, canonical: '', ports: 0
    },
    search: {
      complete: false, nodes: 0, nodeLimit: 0, bestBoundTilesPerMachine: 0, candidates: 0, rejectedByValidation: 0,
      poleSubproblems: { calls: 0, nodes: 0, truncated: 0 }
    }
  };
  cell.objective.canonical = canonicalOf(cell, skeleton.stackText);
  const margins = { left: left.width, right: right.width };
  const analysis = analyzeCell(cell, catalog, rates);
  modelIssues.push(...analysis.issues.map(({ code, message }) => `${code}: ${message}`));
  if (analysis.maxMachinesPerRow < 1) modelIssues.push('CELL_LANE_RATE: maxMachinesPerRow < 1');
  if (modelIssues.length > 0) {
    return { modelIssues, blockIssues: [], validationErrors: [], maxMachinesPerRow: analysis.maxMachinesPerRow, margins, cell };
  }
  cell.ports = cellPorts(cell, analysis.loads);
  const built = buildCellBlock(cell, catalog, {
    id: block.id, label: block.label, machineCount: skeleton.machines, ceilMachineCount: node.ceilMachineCount,
    recipeId: node.recipeId, slots, maxMachinesPerRow: analysis.maxMachinesPerRow
  });
  const blockIssues = built.issues.map(({ code, message }) => `${code}: ${message}`);
  if (blockIssues.length > 0) return { modelIssues, blockIssues, validationErrors: [], maxMachinesPerRow: analysis.maxMachinesPerRow, margins, cell };
  const metrics = computeBlueprintMetrics(built.blueprint, catalog);
  const area = built.blueprint.width * built.blueprint.height;
  const W = cell.period.width;
  cell.objective = {
    probeMachines: skeleton.machines, area, width: built.blueprint.width, height: built.blueprint.height,
    tilesPerMachine: area / skeleton.machines,
    bodyTilesPerMachine: cell.height * W / (cell.period.machines * cell.machineRows.length),
    marginTiles: built.stacks * cell.height * (left.width + right.width),
    entitiesPerMachine: metrics.entityCount / skeleton.machines,
    polesPerMachine: metrics.powerPoleCount / skeleton.machines,
    canonical: cell.objective.canonical,
    ports: built.blueprint.inputs.length + built.blueprint.outputs.length
  };
  if (options.validate === false) {
    return { modelIssues, blockIssues, validationErrors: [], validated: false, maxMachinesPerRow: analysis.maxMachinesPerRow, margins, cell };
  }
  const validation = validate(catalog, prepared, cell, options.ascii ?? false);
  return {
    modelIssues, blockIssues, validationErrors: validation.errors, validated: true, maxMachinesPerRow: analysis.maxMachinesPerRow,
    margins, cell, ...(validation.ascii && { ascii: validation.ascii })
  };
}

/** The full `ValidationPipeline` over the block that `CellRowStamp` builds (as `synth.ts`). */
export function validate(catalog: IGameDataCatalog, prepared: PreparedClass, cell: CellDefinition, withAscii = false) {
  const { spec, block } = prepared;
  const stamp = new CellRowStamp({ schema: 1, catalogVersion: catalog.version, cells: [cell] });
  try {
    const spatial = { ...stamp.build(block, { catalog, intent: spec.intent }), production: block.nodes };
    const errors = createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error');
    return {
      errors: errors.map(({ code, message, tile }) => `${code}${tile ? `@${tile.tx},${tile.ty}` : ''}: ${message}`),
      area: spatial.width * spatial.height,
      ...(withAscii && { ascii: renderGridToAscii(spatial, catalog) })
    };
  } catch (error) {
    return { errors: [`BUILD: ${error instanceof Error ? error.message : String(error)}`], area: 0 };
  }
}

export type { CardinalDir };
