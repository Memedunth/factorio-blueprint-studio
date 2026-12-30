import type { ProductionIntent } from '@fbs/ir';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SpaceAgeSurfaceId } from '@fbs/data';
import { loadGameData } from '../../apps/web/src/catalog/gameData';
import type { GameData } from '../../apps/web/src/catalog/gameData';
import { buildIntent, defaultMachinesOf, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import { createEngineRunner, runEngine } from '../../apps/web/src/generation/runEngine';
import type { GenerationResult } from '../../apps/web/src/generation/types';
import { normalizeIntent } from '../../apps/web/src/share/factoryLink';
import { createWasmRouteKernel, loadKernelModule } from '../../tools/kernel-wasm/src/index.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

/**
 * The site path: blocks close their catalyst loops (`closeCatalystLoops`) with the Rust validators the
 * site loads (`webKernels.ts`) as they do on TypeScript, so the player gets no "connect an external loop" warning
 * (`CATALYST_GROSS_PORTS`) and the same blueprint bytes. The Node builds (`npm run kernel:wasm`, `npm run
 * validators:wasm`) stand in for the web ones (`npm run kernel:web`): the same Rust code. Without them the tests skip.
 */
// Vite puts `highs.wasm` among the build assets (`?url`); in Node the solver finds the WASM in the package itself.
vi.mock('../../apps/web/src/generation/highsPlanner', async () => {
  const { HighsProductionSolver: Solver } = await import('@fbs/solver-highs');
  return { createHighsSolver: () => new Solver({ selectLoadouts: true }) };
});

const wasm = loadKernelModule();
const validators = loadValidatorsModule();
const loadKernels = wasm && validators
  && (async () => ({ routeKernel: createWasmRouteKernel(wasm), validatorKernel: createWasmValidatorKernel(validators) }));
const withKernels = loadKernels && createEngineRunner(loadKernels);

let spaceAge: GameData;
beforeAll(async () => {
  spaceAge = await loadGameData('space-age');
});
afterEach(() => vi.restoreAllMocks());

/** A simple-mode request of the site, as `space-age-site-options.test.tsx` makes it. */
function siteIntent(itemId: string, rate: string, surfaceId?: SpaceAgeSurfaceId): ProductionIntent {
  return surfaceId
    ? normalizeIntent(buildIntent([newRow(itemId, rate, 'second')], { ...defaultOptions, machines: defaultMachinesOf(spaceAge) }, 'simple',
      { game: spaceAge, surfaceId }))
    : normalizeIntent(buildIntent([newRow(itemId, rate, 'second')], defaultOptions, 'simple'));
}

const success = (result: GenerationResult) => {
  if (result.kind !== 'success') throw new Error(`generation failed: ${JSON.stringify(result)}`);
  return result;
};

const requests: Array<{ label: string; intent: () => ProductionIntent; recipe: string }> = [
  { label: 'Gleba iron plates 1/s', intent: () => siteIntent('iron-plate', '1', 'gleba'), recipe: 'iron-bacteria-cultivation' },
  { label: 'Kovarex uranium-235 1/s', intent: () => siteIntent('uranium-235', '1'), recipe: 'kovarex-enrichment-process' },
  { label: 'platform iron ore 1/s', intent: () => siteIntent('iron-ore', '1', 'space-platform'), recipe: 'metallic-asteroid-crushing' }
];

describe('catalyst loops on the site path with the Rust kernels', () => {
  it.skipIf(!withKernels).each(requests)('$label: loops closed, no gross-ports warning, same bytes as TypeScript', { timeout: 240_000 },
    async ({ intent: make, recipe }) => {
      const intent = make();
      const warn = vi.spyOn(console, 'warn');
      const expected = success(await runEngine(intent));
      const actual = success(await withKernels!(intent));
      expect(warn).not.toHaveBeenCalled();
      // The block of the looped recipe is on the plan and closed its loop: the frame's description names it.
      const looped = actual.artifact.blocks.filter(({ spatial }) => spatial.entities.some(({ recipeId }) => recipeId === recipe));
      expect(looped.length).toBeGreaterThan(0);
      for (const { spatial } of looped) expect(spatial.description).toMatch(/Catalyst loop \(/);
      expect(actual.trace.issues.filter(({ code }) => code === 'CATALYST_GROSS_PORTS')).toEqual([]);
      expect(expected.trace.issues.filter(({ code }) => code === 'CATALYST_GROSS_PORTS')).toEqual([]);
      expect(actual.artifact.blueprintString).toBe(expected.artifact.blueprintString);
      expect(actual.trace.issues).toEqual(expected.trace.issues);
    });
});
