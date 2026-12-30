import type { BlockPort, CardinalDir, IGameDataCatalog, PortSpec, SpatialBlueprintIR } from '@fbs/ir';
import { tileKey } from '../grid/beltNetwork.js';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import { isBelt, isPipe, isUndergroundBelt, isUndergroundPipe } from '../grid/entityRoles.js';

const sides: Record<PortSpec['side'], CardinalDir> = { top: 'N', right: 'E', bottom: 'S', left: 'W' };
const specSides: Record<CardinalDir, PortSpec['side']> = { N: 'top', E: 'right', S: 'bottom', W: 'left' };

export function withBlockPorts<T extends SpatialBlueprintIR>(blueprint: T, catalog: IGameDataCatalog): T & { ports: BlockPort[] } {
  const { width, height, entities, inputs, outputs } = blueprint;
  const surface = new Map(entities.map((entity) => [tileKey(entity.tx, entity.ty), entity]));
  const read = ({ id, itemId, isFluid, ratePerSec, offsetTile, side, beltStackSize }: PortSpec, direction: BlockPort['direction']): BlockPort => {
    const tx = side === 'left' ? 0 : side === 'right' ? width - 1 : offsetTile;
    const ty = side === 'top' ? 0 : side === 'bottom' ? height - 1 : offsetTile;
    if (tx === undefined || ty === undefined || !Number.isInteger(tx) || !Number.isInteger(ty)
      || tx < 0 || tx >= width || ty < 0 || ty >= height) {
      throw new Error(`Port ${id} is outside the perimeter of ${blueprint.id}`);
    }
    const entity = surface.get(tileKey(tx, ty));
    const prototype = entity && catalog.getEntity(entity.prototypeId);
    const expected = direction === 'out' ? sides[side] : oppositeDirection[sides[side]];
    const valid = isFluid
      ? isPipe(prototype) || (isUndergroundPipe(prototype) && entity?.dir === sides[side])
      : entity?.dir === expected && (isBelt(prototype)
        || (isUndergroundBelt(prototype) && entity.undergroundType === (direction === 'in' ? 'input' : 'output')));
    const capacity = isFluid
      ? (prototype?.fluidCapacity ?? Infinity)
      : prototype?.beltCapacity !== undefined ? prototype.beltCapacity * (beltStackSize ?? 1) : undefined;
    if (!valid || capacity === undefined || capacity <= 0) {
      throw new Error(`Port ${id} has no compatible ${isFluid ? 'fluid' : 'belt'} connection at (${tx}, ${ty})`);
    }
    return {
      id, tx, ty, side: sides[side], direction, resourceId: itemId, kind: isFluid ? 'fluid' : 'item',
      ratePerSecond: ratePerSec, capacity
    };
  };
  return { ...blueprint, ports: [...inputs.map((port) => read(port, 'in')), ...outputs.map((port) => read(port, 'out'))] };
}

export function toPortSpec(port: BlockPort): PortSpec {
  return {
    id: port.id, itemId: port.resourceId, isFluid: port.kind === 'fluid', ratePerSec: port.ratePerSecond,
    laneCount: 1, side: specSides[port.side], offsetTile: port.side === 'N' || port.side === 'S' ? port.tx : port.ty
  };
}
