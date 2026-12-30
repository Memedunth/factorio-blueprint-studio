import { floorTiles } from '@fbs/engine';
import type { FloorBound } from '@fbs/engine';
import type { FactoryPlanIR, IGameDataCatalog } from '@fbs/ir';
import { catalog } from '../catalog/gameCatalog';

/** Lower bound of area from the blueprint's plan, the same as in the engine quality scoreboard. Shared by the Worker and tests. */
export function computeAreaFloor(plan: FactoryPlanIR, source: IGameDataCatalog = catalog): FloorBound {
  return floorTiles(plan, source, source.listEntities?.().find(({ beaconProfile }) => beaconProfile));
}
