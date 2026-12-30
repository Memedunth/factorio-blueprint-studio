import type { BlueprintWire, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { RED_CIRCUIT_CONNECTOR } from '../codec/blueprintCodec.js';
import { isPipe } from '../grid/entityRoles.js';
import { traceFluid } from '../grid/fluidNetwork.js';
import type { FluidNode } from '../grid/fluidNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { DEFAULT_CIRCUIT_REACH } from '../validators/circuitRule.js';

/** 20 of the 100 units of a pipe, like the fluid reserves in rows (`fluidReserves`) and 5 000 in the cracking tank. */
const reserveLevel = 20;

/**
 * A pump or machine that works only while the pipe `node` holds a fluid reserve. No new hardware is needed: the pipe
 * reports its contents itself, and the wire runs from the nearest pipe of the same network. `undefined` - no pipe within
 * wire reach.
 */
export function gateByPipe(gated: PlacedEntity, node: FluidNode, itemId: string, catalog: IGameDataCatalog): { entity: PlacedEntity; wire: BlueprintWire } | undefined {
  // Distance between centres in doubled integers, as in `CircuitRule`.
  const size = ({ prototypeId, dir }: PlacedEntity) => getEntityFootprint(catalog.getEntity(prototypeId), dir);
  const own = size(gated);
  const gap = (pipe: PlacedEntity) => {
    const { width, height } = size(pipe);
    return (2 * (pipe.tx - gated.tx) + width - own.width) ** 2 + (2 * (pipe.ty - gated.ty) + height - own.height) ** 2;
  };
  const [pipe] = [...traceFluid([node], ({ forward, backward }) => [...forward, ...backward])].map(({ entity }) => entity)
    .filter((entity) => isPipe(catalog.getEntity(entity.prototypeId)) && gap(entity) <= 4 * DEFAULT_CIRCUIT_REACH ** 2)
    .sort((a, b) => gap(a) - gap(b) || a.ty - b.ty || a.tx - b.tx);
  return pipe && {
    entity: { ...gated, controlBehavior: { circuit_enabled: true, circuit_condition: { first_signal: { type: 'fluid', name: itemId }, constant: reserveLevel, comparator: '>' } } },
    wire: [pipe.id, RED_CIRCUIT_CONNECTOR, gated.id, RED_CIRCUIT_CONNECTOR]
  };
}
