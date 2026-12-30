import { readFileSync, writeFileSync } from 'node:fs';
import type { ExportArtifact, ProductionIntent, ProductionNode, ValidationIssue } from '@fbs/ir';
import { baseGameData, defaultSurfaceId, loadGameData } from '../../../apps/web/src/catalog/gameData.js';
import { machineGroupsFor, surfacePreferredMachines } from '../../../apps/web/src/catalog/surfaceMachines.js';
import { buildIntent, defaultOptions, newRow } from '../../../apps/web/src/form/factoryForm.js';
import type { FactoryOptions } from '../../../apps/web/src/form/factoryForm.js';
import { createEngineRunner } from '../../../apps/web/src/generation/runEngine.js';
import { createWasmRouteKernel, loadKernelModule } from '../../kernel-wasm/src/index.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../validators-wasm/src/index.js';
import { isShort } from './requestCases.js';
import type { StandRequest } from './requestCases.js';

/**
 * Generation of one request by the site's code (`apps/web/src/generation/runEngine.ts`): the same planner, row
 * strategy, Rust kernels and form defaults. A separate process per request (`requests.ts`): a crash, out of memory or a
 * hung engine costs one request, not the whole run.
 */
export interface GeneratedRequest {
  intent?: ProductionIntent;
  /** Why the engine gave no blueprint. */
  refused?: string;
  artifact?: ExportArtifact;
  nodes: readonly ProductionNode[];
  issues: readonly ValidationIssue[];
  ms: number;
}

/** Full request: the site form builds the short one, and a Space Age request without machines gets the surface machines. */
async function intentOf({ gameVersion, surface, intent }: StandRequest): Promise<ProductionIntent> {
  const game = gameVersion === 'space-age' ? await loadGameData('space-age') : baseGameData;
  if (!isShort(intent)) {
    const surfaceId = intent.options.surfaceId ?? surface ?? defaultSurfaceId;
    if (gameVersion === 'vanilla') return { ...intent, options: { ...intent.options, gameVersion: 'vanilla-2.0' } };
    return {
      ...intent,
      options: { preferredMachines: surfacePreferredMachines(game, surfaceId, {}), ...intent.options, gameVersion: 'space-age', surfaceId }
    };
  }
  const surfaceId = gameVersion === 'space-age' ? surface ?? defaultSurfaceId : undefined;
  const machines: Record<string, string> = {};
  for (const id of intent.machines ?? []) {
    const group = machineGroupsFor(game, surfaceId).find((candidate) => candidate.machines.includes(id));
    if (!group) throw new Error(`machine ${id} is not a choice of the site`);
    machines[group.role] = id;
  }
  const options = {
    ...defaultOptions, machines: gameVersion === 'space-age' ? machines : { ...defaultOptions.machines, ...machines },
    ...(intent.layout && { layoutMode: intent.layout }), ...(intent.belt && { beltTier: intent.belt }),
    ...(intent.modules && { modulePreset: intent.modules }), ...(intent.profile && { optimizationProfile: intent.profile }),
    ...(intent.beaconDensity !== undefined && { beaconDensity: intent.beaconDensity })
  } as FactoryOptions;
  return buildIntent([newRow(intent.item, String(intent.ratePerSecond))], options, 'advanced',
    { game, surfaceId, ...(intent.supplied && { suppliedItems: intent.supplied }) });
}

async function generate(request: StandRequest): Promise<GeneratedRequest> {
  let intent: ProductionIntent;
  try {
    intent = await intentOf(request);
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error), nodes: [], issues: [], ms: 0 };
  }
  const run = createEngineRunner(async () => {
    const route = loadKernelModule();
    const validators = loadValidatorsModule();
    return { ...(route && { routeKernel: createWasmRouteKernel(route) }), ...(validators && { validatorKernel: createWasmValidatorKernel(validators) }) };
  });
  const started = performance.now();
  const result = await run(intent, undefined, request.planner);
  const ms = Math.round(performance.now() - started);
  const issues = result.trace?.issues ?? [];
  const nodes = result.trace?.graph.nodes ?? [];
  if (result.kind === 'success') return { intent, artifact: result.artifact, nodes, issues, ms };
  const errors = [...new Set(issues.filter(({ severity }) => severity === 'error').map(({ code, message }) => `${code}: ${message}`))];
  return { intent, refused: `${result.code}: ${result.message ?? errors.slice(0, 3).join('; ')}`, nodes, issues, ms };
}

const [input, output] = process.argv.slice(-2);
writeFileSync(output!, JSON.stringify(await generate(JSON.parse(readFileSync(input!, 'utf8')) as StandRequest)));
