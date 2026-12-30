import type { BlueprintWire, IGameDataCatalog, PlacedEntity, PortSpec } from '@fbs/ir';
import { RED_CIRCUIT_CONNECTOR } from '../codec/blueprintCodec.js';
import { getRotatedFluidBox } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import type { TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';

/**
 * The cracking rule from recipe data: exactly two fluid ingredients and one fluid product, and only one ingredient is
 * paid (`getRawInputWeight` > 0; pump water is free). A pump with a condition on a tank lets this fluid through only
 * above a reserve, so cracking takes the surplus, not the whole flow. Returns the ID of the controlled fluid or
 * `undefined`. On vanilla: `heavy-oil-cracking` -> `heavy-oil` and `light-oil-cracking` -> `light-oil`.
 *
 * There is something to balance only when the paid fluid comes from a recipe together with other fluids (oil refining):
 * then it arrives in a fixed proportion with its siblings, and cracking must take only its surplus. A fluid without such
 * a producer (water from ice on Fulgora, when heavy oil is the sea raw material; holmium solution) needs no control:
 * the block takes its planned flow like any other input.
 */
export function controlledCrackingFluid(catalog: IGameDataCatalog, recipeId: string): string | undefined {
  const recipe = catalog.getRecipe(recipeId);
  const fluids = recipe.ingredients.filter(({ isFluid }) => isFluid);
  const [product, ...rest] = recipe.results;
  if (fluids.length !== 2 || !product?.isFluid || rest.length) return undefined;
  const paid = fluids.filter(({ itemId }) => itemId !== product.itemId && (catalog.getRawInputWeight?.(itemId) ?? 1) > 0);
  if (paid.length !== 1) return undefined;
  const { itemId } = paid[0]!;
  const coProduct = catalog.getRecipesProducing(itemId)
    .some(({ results }) => results.filter(({ isFluid }) => isFluid).length > 1);
  return coProduct ? itemId : undefined;
}

/**
 * The share of fluid from which other consumers starve next to cracking without a condition. Measured in the game, not
 * derived: 0.22 and less gave the plan, 0.24 gave 94 % of plan, 0.269 gave 89 %, 0.6 gave 40 %.
 */
export const safeCrackingShare = 0.22;

export function crackingPumpCount(ratePerSec: number, catalog: IGameDataCatalog): number {
  const pumpCapacity = logisticPalette(catalog).pump.fluidCapacity ?? 1200;
  return Math.max(1, Math.ceil(ratePerSec / pumpCapacity - 1e-9));
}

export interface CrackingControlLayout {
  port: PortSpec;
  trunkStartY: number;
  segmentStartY: number;
  boundaryX: number;
  pole: PlacedEntity;
  wire: BlueprintWire;
  wires: BlueprintWire[];
  powerConnections: Array<[number, number]>;
  minWidth: number;
}

export function addCrackingControl(
  grid: TileGrid,
  catalog: IGameDataCatalog,
  port: PortSpec,
  trunkX: number,
  poleId: string,
  leftEdge = trunkX
): CrackingControlLayout {
  const { pipe, pipeToGround, storageTank: tankPrototype } = logisticPalette(catalog);
  const tankPorts = tankPrototype.fluidBoxes!.map((box) => getRotatedFluidBox(tankPrototype, box, 'E'));
  const inlet = tankPorts.find(({ side }) => side === 'N')!;
  const outlet = tankPorts.find(({ side }) => side === 'S')!;
  const pumpProto = logisticPalette(catalog).pump;
  const pumpHeight = getEntityFootprint(pumpProto, 'S').height;
  const poleProto = catalog.getEntity(poleId);
  const poleSize = getEntityFootprint(poleProto, 'N');
  const pumpCount = crackingPumpCount(port.ratePerSec, catalog);

  if (pumpCount === 1) {
    // Preserve exact 1-pump geometry for all rates within single-pump capacity.
    const tankX = trunkX - outlet.dx;
    const tankY = 1;
    const boundaryX = tankX + inlet.dx;
    grid.place({ prototypeId: pipe.id, tx: boundaryX, ty: 0, dir: 'N' });
    const tank = grid.place({ prototypeId: tankPrototype.id, tx: tankX, ty: tankY, dir: 'E' });
    const pumpY = tankY + outlet.dy + 1;
    const pump = grid.place({
      prototypeId: pumpProto.id, tx: trunkX, ty: pumpY, dir: 'S',
      controlBehavior: {
        circuit_enabled: true,
        circuit_condition: { first_signal: { type: 'fluid', name: port.itemId }, constant: 5000, comparator: '>' }
      }
    });
    const pole = grid.place({ prototypeId: poleId, tx: boundaryX, ty: pumpY + pumpHeight - poleSize.height, dir: 'N' });
    const wire: BlueprintWire = [pump.id, RED_CIRCUIT_CONNECTOR, tank.id, RED_CIRCUIT_CONNECTOR];
    const trunkStartY = pumpY + pumpHeight;
    const segmentStartY = trunkStartY - 1;
    return { port, trunkStartY, segmentStartY, boundaryX, pole, wire, wires: [wire], powerConnections: [], minWidth: 0 };
  }

  const bankX = Math.max(trunkX, leftEdge);
  const tankY = 1;
  const boundaryX = bankX + inlet.dx;
  grid.place({ prototypeId: pipe.id, tx: boundaryX, ty: 0, dir: 'N' });
  const tank = grid.place({ prototypeId: tankPrototype.id, tx: bankX, ty: tankY, dir: 'E' });
  const distY = tankY + outlet.dy + 1;
  const minDistX = Math.min(bankX, bankX + outlet.dx);
  const maxDistX = Math.max(bankX + pumpCount - 1, bankX + outlet.dx);
  for (let x = minDistX; x <= maxDistX; x++) {
    grid.place({ prototypeId: pipe.id, tx: x, ty: distY, dir: 'N' });
  }

  const pumpY = distY + 1;
  const pumps: PlacedEntity[] = [];
  for (let i = 0; i < pumpCount; i++) {
    pumps.push(grid.place({
      prototypeId: pumpProto.id,
      tx: bankX + i,
      ty: pumpY,
      dir: 'S',
      controlBehavior: {
        circuit_enabled: true,
        circuit_condition: { first_signal: { type: 'fluid', name: port.itemId }, constant: 5000, comparator: '>' }
      }
    }));
  }

  const wires: BlueprintWire[] = [];
  let prevCircuit: PlacedEntity = tank;
  for (const pump of pumps) {
    wires.push([pump.id, RED_CIRCUIT_CONNECTOR, prevCircuit.id, RED_CIRCUIT_CONNECTOR]);
    prevCircuit = pump;
  }

  const collectY = pumpY + pumpHeight;
  for (let x = bankX; x < bankX + pumpCount; x++) {
    grid.place({ prototypeId: pipe.id, tx: x, ty: collectY, dir: 'N' });
  }
  if (bankX > trunkX) {
    grid.place({ prototypeId: pipe.id, tx: trunkX, ty: collectY, dir: 'N' });
    if (bankX - trunkX === 2) {
      grid.place({ prototypeId: pipe.id, tx: trunkX + 1, ty: collectY, dir: 'N' });
    } else if (bankX - trunkX > 2) {
      grid.place({ prototypeId: pipeToGround.id, tx: trunkX + 1, ty: collectY, dir: 'W' });
      grid.place({ prototypeId: pipeToGround.id, tx: bankX - 1, ty: collectY, dir: 'E' });
    }
  }

  const poleY = collectY + 1;
  const trunkStartY = poleY + poleSize.height;
  for (let y = collectY + 1; y < trunkStartY; y++) {
    grid.place({ prototypeId: pipe.id, tx: trunkX, ty: y, dir: 'N' });
  }

  const wireReach = Math.floor(poleProto.wireReach ?? 9);
  const radius2 = 2 * (poleProto.powerSupplyRadius ?? 3.5);
  const coversTileX = (px: number, tx: number) =>
    2 * tx < 2 * px + poleSize.width + radius2 && 2 * (tx + 1) > 2 * px + poleSize.width - radius2;

  const poles: PlacedEntity[] = [];
  const powerConnections: Array<[number, number]> = [];
  let nextStart = bankX;
  const maxPumpX = bankX + pumpCount - 1;
  while (nextStart <= maxPumpX) {
    let px = Math.max(trunkX + 1, nextStart);
    while (px + 1 <= maxPumpX && coversTileX(px + 1, nextStart)) {
      px++;
    }
    if (!coversTileX(px, nextStart)) {
      px = nextStart;
    }
    if (poles.length > 0) {
      const prevPx = poles.at(-1)!.tx;
      if (px - prevPx > wireReach) px = prevPx + wireReach;
    }
    const pole = grid.place({ prototypeId: poleId, tx: px, ty: poleY, dir: 'N' });
    if (poles.length > 0) powerConnections.push([poles.at(-1)!.id, pole.id]);
    poles.push(pole);
    let rightmost = nextStart;
    while (coversTileX(px, rightmost + 1) && rightmost < maxPumpX) {
      rightmost++;
    }
    nextStart = rightmost + 1;
  }

  const tankFootprint = getEntityFootprint(tankPrototype, 'E');
  const minWidth = Math.max(
    bankX + tankFootprint.width,
    bankX + pumpCount,
    poles.at(-1)!.tx + poleSize.width
  );

  return {
    port,
    trunkStartY,
    segmentStartY: collectY - 1,
    boundaryX,
    pole: poles[0]!,
    wire: wires[0]!,
    wires,
    powerConnections,
    minWidth
  };
}
