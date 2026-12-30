import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BlueprintCodec } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { planetPowerCases } from './planetPowerCases.js';
import type { PlanetPowerCase } from './planetPowerCases.js';
import { spaceAgeCatalog } from './spaceAgeMeasure.js';
import { runSpaceAgeProbe } from './spaceAgeStand.js';
import { TOOL_DIR } from './stand.js';

/**
 * Space Age power stations and mining on a real planet surface (`lua/planetPower.lua`). A station's network is loaded
 * exactly to plan; a mining site gets power and deposits under its drills. Scenarios — `planetPowerCases.ts`.
 *
 *   FBS_GAME_SLOTS=6 npx vite-node -c vitest.config.ts tools/ingame-verify/src/planetPower.ts -- [id…] [--dry]
 *
 * A solar station goes through a day of warm-up and a day of measurement: the final charge must be no less than at start.
 */

const OUT = path.join(TOOL_DIR, '.work', 'space-age');
const sides = { left: 'W', right: 'E', top: 'N', bottom: 'S' } as const;

function job(item: PlanetPowerCase, catalog: IGameDataCatalog): Record<string, unknown> {
  const { blueprint } = item;
  return {
    id: item.id, planet: item.planet, plannedMW: item.plannedMW, exportString: new BlueprintCodec().encode(blueprint, catalog),
    width: blueprint.width, height: blueprint.height, expectedCount: blueprint.entities.length,
    minTx: Math.min(...blueprint.entities.map(({ tx }) => tx)), minTy: Math.min(...blueprint.entities.map(({ ty }) => ty)),
    warmupTicks: item.warmupTicks, measureTicks: item.measureTicks, tolerancePct: 1,
    shoreTile: item.shoreTile, bootstrapMW: item.bootstrapMW, loadTick: item.loadTick, bootstrapFuel: item.bootstrapFuel, bootstrapEntity: 'heating-tower', pour: item.pour,
    bootstrapCount: item.bootstrapCount, charge: item.charge, resource: item.resource, outputs: item.outputs,
    ports: (['in', 'out'] as const).flatMap((direction) => (direction === 'in' ? blueprint.inputs : blueprint.outputs).map((port) => {
      const side = sides[port.side];
      const offset = port.offsetTile ?? 0;
      return {
        id: port.id, direction, side, kind: port.isFluid ? 'fluid' : 'item', resource: port.itemId,
        tx: side === 'W' ? 0 : side === 'E' ? blueprint.width - 1 : offset, ty: side === 'N' ? 0 : side === 'S' ? blueprint.height - 1 : offset
      };
    }))
  };
}

interface PlanetPowerReport {
  passed: boolean;
  problems: string[];
  deliveredMW: number;
  brownoutTicks: number;
  charge?: { startMJ: number; minMJ: number; endMJ: number; capacityMJ: number };
}

async function main(args: readonly string[]): Promise<number> {
  const wanted = args.filter((arg) => !arg.startsWith('--'));
  const catalog = await spaceAgeCatalog();
  let failed = 0;
  mkdirSync(OUT, { recursive: true });
  const cases = (await planetPowerCases()).map((build) => build()).filter(({ id }) => !wanted.length || wanted.includes(id));
  // Each run waits for a free slot itself; the time offset keeps several from seeing the same free slot.
  await Promise.all(cases.map(async (item, index) => {
    const errors = item.issues.filter(({ severity }) => severity === 'error');
    console.log(`${item.id}: ${item.blueprint.entities.length} entities, ${item.blueprint.width}×${item.blueprint.height}, ${errors.length} errors`);
    if (args.includes('--dry')) return;
    await new Promise((resolve) => setTimeout(resolve, index * 7_000));
    const raw = await runSpaceAgeProbe<PlanetPowerReport>(item.id, 'planetPower.lua', job(item, catalog),
      item.warmupTicks + item.measureTicks + 600, item.lightning !== true);
    // A station living off stored charge passes the window without a brownout: charge over a whole day must not shrink.
    // Lightning strikes are random, so there the limit is a tenth of the capacity over all measured days.
    const allowed = item.lightning ? 0.1 : 0.01;
    const drained = raw.charge !== undefined && raw.charge.capacityMJ > 0 && raw.charge.endMJ < raw.charge.startMJ - allowed * raw.charge.capacityMJ;
    const passed = raw.passed && !drained && !errors.length;
    writeFileSync(path.join(OUT, `${item.id}.json`), JSON.stringify({ ...raw, drained, passed }, null, 2));
    console.log(JSON.stringify({ ...raw, drained, passed }));
    if (!passed) failed++;
  }));
  return failed ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2).filter((arg) => arg !== '--'));
