import type { IGameDataCatalog, PlacedEntity, PortSpec, SurfacePrototype, ValidationIssue } from '@fbs/ir';
import { heatComposedBlueprint } from '../assemblers/aquiloHeating.js';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { burnerFuelItemId } from '../solvers/machineSelection.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { findFastInserter, findHeatingTower } from '../stamps/heatedRow.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { HeatingCoverageRule } from '../validators/heatingCoverageRule.js';
import { bridgeGroups, poleCoversEntity } from './powerPoles.js';
import type { GridTile } from './powerPoles.js';

/** Rows of the heating annex: the fuel belt, the arm, the tower and a free row for heat pipes. */
const annexRows = { belt: 0, arm: 1, tower: 2, height: 6 } as const;

const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, index) => from + index);

export interface HeatedBlueprint {
  blueprint: WiredBlueprint;
  /** Shift of the original inside the new blueprint. */
  shift: GridTile;
  fuel: { itemId: string; ratePerSecond: number };
  issues: ValidationIssue[];
}

/** Codes of the caller: no heat for the blueprint, a pole that does not fit, and the warning about the first fuel. */
export interface HeatingFailure {
  error: (reason: 'heat' | 'pole', message: string) => Error;
  /** What to do when heat pipes have no way to every building. */
  advice: string;
  startCode: string;
}

/**
 * A finished blueprint for a surface where buildings freeze: a heating tower with its own fuel belt stands along the side
 * without the output port, and heat pipes run from it to every building (`heatComposedBlueprint`, the same router that
 * heats Aquilo factories). `catalog` carries the surface.
 */
export function heatWithTower(
  blueprint: WiredBlueprint, poleId: string, requestedFuel: string | undefined, catalog: IGameDataCatalog, failure: HeatingFailure
): HeatedBlueprint {
  // Buildings and pipes on the edge may leave no way around them: then the blueprint gets a free ring of one tile.
  for (const ring of [0, 1]) {
    const heated = layAnnex(blueprint, poleId, requestedFuel, catalog, failure, ring);
    if (!new HeatingCoverageRule().validate(heated.blueprint, catalog).length) return heated;
  }
  throw failure.error('heat', `Heat pipes do not reach every building: ${failure.advice}`);
}

function layAnnex(
  blueprint: WiredBlueprint, poleId: string, requestedFuel: string | undefined, catalog: IGameDataCatalog, failure: HeatingFailure, ring: number
): HeatedBlueprint {
  const surface = surfaceScopeOf(catalog)?.surface as SurfacePrototype;
  const tower = findHeatingTower(catalog);
  const itemId = tower && burnerFuelItemId(tower, catalog, requestedFuel);
  const fuelMJ = itemId && catalog.getFuelValueMJ?.(itemId);
  if (!tower?.burnerPowerKW || !itemId || !fuelMJ) {
    throw failure.error('heat', `${surface.id} freezes buildings, and the catalog has no heating tower with fuel`);
  }
  const arm = findFastInserter(catalog);
  const pole = catalog.getEntity(poleId);
  const below = blueprint.outputs.some(({ side }) => side === 'top');
  const width = Math.max(blueprint.width + 2 * ring, tower.baseWidth + 2);
  const height = blueprint.height + annexRows.height + ring;
  const shift = { tx: ring, ty: below ? ring : annexRows.height };
  /** Row of the annex counted from its outer edge. */
  const row = (offset: number, size = 1) => (below ? height - offset - size : offset);

  const grid = new TileGrid(catalog);
  const ids = new Map(blueprint.entities.map(({ id, ...entity }) => [id, grid.place({ ...entity, tx: entity.tx + shift.tx, ty: entity.ty + shift.ty })]));
  const armColumn = Math.floor(tower.baseWidth / 2);
  const belt = catalog.getBeltEntityId('yellow');
  for (let tx = 0; tx <= armColumn; tx++) grid.place({ prototypeId: belt, tx, ty: row(annexRows.belt), dir: 'E' });
  const armEntity = grid.place({ prototypeId: arm.id, tx: armColumn, ty: row(annexRows.arm), dir: below ? 'S' : 'N' });
  const towerAt = grid.place({ prototypeId: tower.id, tx: 0, ty: row(annexRows.tower, tower.baseHeight), dir: 'N' });

  const connections = (blueprint.powerConnections ?? []).map(([a, b]): [number, number] => [ids.get(a)!.id, ids.get(b)!.id]);
  const wires = new Map<number, number>();
  const fieldPoles = [...ids.values()].filter(({ prototypeId }) => prototypeId === poleId);
  for (const { id } of fieldPoles) wires.set(id, connections.filter((pair) => pair.includes(id)).length);
  const reach = pole.wireReach ?? 0;
  const near = (a: GridTile, b: GridTile) => (a.tx - b.tx) ** 2 + (a.ty - b.ty) ** 2 <= reach * reach;
  const put = (tile: GridTile): PlacedEntity => {
    const entity = grid.place({ prototypeId: poleId, ...tile, dir: 'N' });
    wires.set(entity.id, 0);
    return entity;
  };
  const wire = (a: PlacedEntity, b: PlacedEntity) => {
    connections.push([a.id, b.id]);
    for (const { id } of [a, b]) wires.set(id, wires.get(id)! + 1);
  };
  // Beside the arm, clear of the heat connector in the middle of the tower.
  const tile = { tx: armColumn + 1, ty: row(annexRows.arm) };
  if (!poleCoversEntity(pole, { ...tile, dir: 'N' }, arm, armEntity)) throw failure.error('pole', `${poleId} does not power the fuel arm`);
  const first = put(tile);
  const joined = bridgeGroups([first], fieldPoles, {
    reach, near, wires, width, height, canPlace: ({ tx, ty }) => grid.canPlace(poleId, tx, ty, 'N')
  });
  if (!joined) throw failure.error('pole', `${poleId} cannot join the fuel arm to the other poles`);
  let previous = joined.from;
  for (const step of joined.path) {
    const entity = put(step);
    wire(previous, entity);
    previous = entity;
  }
  wire(previous, joined.to);

  const ratePerSecond = tower.burnerPowerKW / (fuelMJ * 1000);
  const move = (port: PortSpec): PortSpec => ({
    ...port, offsetTile: (port.offsetTile ?? 0) + (port.side === 'left' || port.side === 'right' ? shift.ty : shift.tx)
  });
  const outputs = blueprint.outputs.map(move);
  const inputs = blueprint.inputs.map(move);
  // Ports go on to the new edge over the free ring, or past a blueprint narrower than the annex.
  const pipe = logisticPalette(catalog).pipe.id;
  const inward = { left: 'E', right: 'W', top: 'S', bottom: 'N' } as const;
  for (const { side, offsetTile, isFluid } of [...outputs, ...inputs]) {
    const at = offsetTile!;
    const tiles = side === 'left' ? range(0, shift.tx).map((tx) => ({ tx, ty: at }))
      : side === 'right' ? range(shift.tx + blueprint.width, width).map((tx) => ({ tx, ty: at }))
        : side === 'top' ? range(0, shift.ty).map((ty) => ({ tx: at, ty })) : range(shift.ty + blueprint.height, height).map((ty) => ({ tx: at, ty }));
    for (const tile of tiles) grid.place(isFluid ? { prototypeId: pipe, ...tile, dir: 'N' } : { prototypeId: belt, ...tile, dir: inward[side!] });
  }
  const { ports: _ports, ...plain } = blueprint as WiredBlueprint & { ports?: unknown };
  const annexed = withBlockPorts<WiredBlueprint>({
    ...plain, width, height, entities: [...grid.getEntities()], outputs, powerConnections: connections,
    inputs: [...inputs, {
      id: `${blueprint.id}-in-${itemId}`, itemId, isFluid: false, laneCount: 1, side: 'left', offsetTile: row(annexRows.belt), ratePerSec: ratePerSecond
    }]
  }, catalog);
  const { composition: _composition, ...heated } = heatComposedBlueprint({ ...annexed, composition: { blocks: [], beltFlows: [], fluidGroups: [] } }, catalog);
  // A heat pipe outside the edge moves the whole blueprint once more.
  const moved = heated.entities.find(({ prototypeId }) => prototypeId === tower.id)!;
  return {
    blueprint: heated, shift: { tx: shift.tx + moved.tx - towerAt.tx, ty: shift.ty + moved.ty - towerAt.ty }, fuel: { itemId, ratePerSecond },
    issues: [{
      code: failure.startCode, severity: 'warning', blockId: blueprint.id,
      message: `Buildings freeze on ${surface.id}: put the first ${itemId} into the ${tower.id} by hand, it thaws its own fuel belt; on ice and ice platforms lay concrete under the blueprint first`
    }]
  };
}
