import type { BlockPort, CardinalDir, IGameDataCatalog } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { toPortSpec } from '../stamps/blockPorts.js';
import type { Instance } from './factory.js';

/**
 * A workshop rotated by 180°: link ports move from west to east. There is no mirroring, so splitter priorities and filters
 * (left and right are relative to the direction) and wires between entities stay the same.
 */
const turned = new WeakMap<WiredBlueprint, WiredBlueprint>();

function turnBlueprint(blueprint: WiredBlueprint, catalog: IGameDataCatalog): WiredBlueprint {
  const known = turned.get(blueprint);
  if (known) return known;
  const { width, height } = blueprint;
  const entities = blueprint.entities.map((entity) => {
    const prototype = catalog.getEntity(entity.prototypeId);
    const size = getEntityFootprint(prototype, entity.dir);
    return { ...entity, tx: width - entity.tx - size.width, ty: height - entity.ty - size.height,
      dir: prototype.rotatable ? oppositeDirection[entity.dir] : entity.dir };
  });
  const ports = blueprint.ports!.map((port) => turnPort(port, width, height));
  const result: WiredBlueprint = { ...blueprint, entities, ports,
    inputs: ports.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec) };
  turned.set(blueprint, result);
  return result;
}

const turnPort = (port: BlockPort, width: number, height: number): BlockPort => ({
  ...port, tx: width - 1 - port.tx, ty: height - 1 - port.ty, side: oppositeDirection[port.side as CardinalDir]
});

export function turnInstance(instance: Instance, catalog: IGameDataCatalog): Instance {
  const { width, height } = instance.blueprint;
  return {
    ...instance, blueprint: turnBlueprint(instance.blueprint, catalog),
    ports: instance.ports.map((entry) => ({
      ...entry, side: entry.side === 'W' ? 'E' : 'W', y: height - 1 - entry.y, port: turnPort(entry.port, width, height)
    }))
  };
}

/** Empty outer rows of a workshop (a beacon row with no beacon left) drop off: the neighbour gets closer. */
export function cropped<T extends Omit<Instance, 'copy' | 'workshop'>>(instance: T, catalog: IGameDataCatalog): T {
  const { blueprint, ports } = instance;
  let [top, bottom] = [blueprint.height, 0];
  for (const { prototypeId, ty, dir } of blueprint.entities) {
    top = Math.min(top, ty);
    bottom = Math.max(bottom, ty + getEntityFootprint(catalog.getEntity(prototypeId), dir).height);
  }
  if (!top && bottom === blueprint.height) return instance;
  const raised = (port: BlockPort): BlockPort => ({ ...port, ty: port.ty - top });
  const own = blueprint.ports!.map(raised);
  return {
    ...instance, ports: ports.map((entry) => ({ ...entry, y: entry.y - top, port: raised(entry.port) })),
    blueprint: {
      ...blueprint, height: bottom - top, entities: blueprint.entities.map((entity) => ({ ...entity, ty: entity.ty - top })), ports: own,
      inputs: own.filter(({ direction }) => direction === 'in').map(toPortSpec), outputs: own.filter(({ direction }) => direction === 'out').map(toPortSpec)
    }
  };
}
