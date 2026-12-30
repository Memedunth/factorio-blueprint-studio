import { BlueprintCodec, buildRailBlocks, createRailwayValidation, type RailJunctionModule } from '@fbs/engine';
import type { RailTrafficJob, RailTrafficResult } from '../../ingame-verify/src/railTraffic.js';
import type { IGameDataCatalog } from '@fbs/ir';
import { TRAFFIC_SETS, catalog as vanilla } from './evaluate.js';
import type { TrainSpec } from './train.js';

const codec = new BlueprintCodec();

/** Job of the in-game stand for a module. Throws when our own validation already finds an error. */
export function standJob(
  id: string, module: RailJunctionModule, train: TrainSpec, set: number, extra: Partial<RailTrafficJob> & { minutes: number },
  catalog: IGameDataCatalog = vanilla
): RailTrafficJob {
  const { blueprint, ports, routes } = module;
  const errors = createRailwayValidation().run(blueprint, catalog)
    .filter(({ severity }) => severity === 'error');
  if (errors.length) throw new Error(`${id}: ${errors.map(({ code, message }) => `${code} ${message}`).join('; ')}`);
  return {
    id, exportString: codec.encode(blueprint, catalog), expectedCount: blueprint.rails!.length + blueprint.entities.length,
    width: blueprint.width, height: blueprint.height,
    ports: ports.map(({ id: port, role, x2, y2, dir16 }) => ({ id: port, role, x2, y2, dir16: dir16 as 0 | 4 | 8 | 12 })),
    routes: routes.map(({ from, to, movement }) => ({ from, to, weight: TRAFFIC_SETS[set]![movement] })),
    train: { front: train.front, wagons: train.wagons, rear: train.rear }, fuel: train.fuel, fuelCount: 50,
    // All seven levels of the braking force research.
    brakingBonus: 1, seed: 1, warmupMinutes: 5, stopOnDeadlock: true, ...extra
  };
}

/** Compares the blocks of the game with ours. Returns the number of rails that the two split differently. */
export function blockMismatches(module: RailJunctionModule, result: RailTrafficResult, catalog: IGameDataCatalog = vanilla): number {
  const ours = buildRailBlocks(module.blueprint.rails!, catalog);
  const theirs = new Map((result.blocks ?? []).map((rail) => [`${rail.name}:${rail.direction}:${rail.tx}:${rail.ty}`, rail.block]));
  const forward = new Map<number, number>();
  const back = new Map<number, number>();
  let wrong = 0;
  ours.graph.nodes.forEach(({ rail, type }, index) => {
    const game = theirs.get(`${type}:${rail.direction}:${rail.tx}:${rail.ty}`);
    const own = ours.blockOf[index]!;
    if (game === undefined) {
      wrong++;
      return;
    }
    if (!forward.has(own)) forward.set(own, game);
    if (!back.has(game)) back.set(game, own);
    if (forward.get(own) !== game || back.get(game) !== own) wrong++;
  });
  return wrong + Math.abs(theirs.size - ours.graph.nodes.length);
}
