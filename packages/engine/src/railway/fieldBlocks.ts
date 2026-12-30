import type { BlueprintWire, IGameDataCatalog } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import type { CityBlockNetwork } from './cityBlockNetwork.js';

/**
 * The blocks of a finished field one by one, each with its own half of the roads around it. Every entity, rail and tile of the field
 * belongs to exactly one block, so all blocks together are the field again. In the game each block snaps to the same absolute grid: the
 * player puts them side by side in any order and the tracks meet.
 */
export interface FieldBlock {
  readonly column: number;
  readonly row: number;
  /** Its upper left tile in the field. */
  readonly tx: number;
  readonly ty: number;
  /** Names of the train stops that stand in it. */
  readonly stations: readonly string[];
  readonly blueprint: WiredBlueprint;
}

/** Where the blocks of a field lie: the middle of a junction and the way to the next ones, in tiles. */
export interface FieldFrame {
  readonly middle: { readonly tx: number; readonly ty: number };
  readonly pitch: number;
  readonly height: number;
}

/** Frame of a built network; `undefined` without a workshop. In a dense field the origin of the modules is the first junction. */
export function fieldFrame({ modules: [first] }: Pick<CityBlockNetwork, 'modules'>, isDense: boolean): FieldFrame | undefined {
  if (!first) return undefined;
  const { cell, origin } = first.module;
  return { middle: isDense ? origin : cell.middle, pitch: cell.options.pitch, height: cell.options.height };
}

const modulo = (value: number, by: number) => ((value % by) + by) % by;
const clamp = (value: number, count: number) => Math.min(count - 1, Math.max(0, value));

interface Box { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }

/** `field` is the first page of the book: `BlueprintCodec.fromDto` or the blueprint of the network. */
export function cutFieldBlocks(field: WiredBlueprint, { middle, pitch, height }: FieldFrame, catalog: IGameDataCatalog): FieldBlock[] {
  const railways = new Map((catalog.listRailways?.() ?? []).map((prototype) => [prototype.id, prototype]));
  const entityBox = ({ prototypeId, tx, ty, dir }: WiredBlueprint['entities'][number]): Box => {
    const size = getEntityFootprint(catalog.getEntity(prototypeId), dir);
    return { left: tx, top: ty, right: tx + size.width, bottom: ty + size.height };
  };
  const railBox = ({ prototypeId, tx, ty, direction }: NonNullable<WiredBlueprint['rails']>[number]): Box => {
    const footprint = railways.get(prototypeId)?.footprints?.[direction];
    return { left: tx, top: ty, right: tx + (footprint?.width ?? 2), bottom: ty + (footprint?.height ?? 2) };
  };
  const entities = field.entities.map((item) => ({ item, box: entityBox(item) }));
  const rails = (field.rails ?? []).map((item) => ({ item, box: railBox(item) }));
  const tiles = (field.tiles ?? []).map((item) => ({ item, box: { left: item.tx, top: item.ty, right: item.tx + 1, bottom: item.ty + 1 } }));
  const all = [...entities, ...rails, ...tiles];
  if (!all.length) return [];
  // The road along the far edges reaches over the last junctions, but never by a whole block.
  const columns = Math.max(1, Math.floor((all.reduce((most, { box }) => Math.max(most, box.right), -Infinity) - middle.tx) / pitch));
  const rows = Math.max(1, Math.floor((all.reduce((most, { box }) => Math.max(most, box.bottom), -Infinity) - middle.ty) / height));
  // What stands outside of the grid, a terminal or the outer half of a road, goes with the nearest block.
  const keyOf = ({ left, top, right, bottom }: Box) => clamp(Math.floor(((left + right) / 2 - middle.tx) / pitch), columns)
    + columns * clamp(Math.floor(((top + bottom) / 2 - middle.ty) / height), rows);
  const groups = Array.from({ length: columns * rows }, () => ({
    entities: [] as typeof entities, rails: [] as typeof rails, tiles: [] as typeof tiles
  }));
  const homeOf = new Map<number, number>();
  for (const entry of entities) {
    const key = keyOf(entry.box);
    groups[key]!.entities.push(entry);
    homeOf.set(entry.item.id, key);
  }
  for (const entry of rails) groups[keyOf(entry.box)]!.rails.push(entry);
  for (const entry of tiles) groups[keyOf(entry.box)]!.tiles.push(entry);

  return groups.flatMap((group, key): FieldBlock[] => {
    const own = [...group.entities, ...group.rails, ...group.tiles];
    if (!own.length) return [];
    // Rails keep their even grid.
    const left = 2 * Math.floor(own.reduce((least, { box }) => Math.min(least, box.left), Infinity) / 2);
    const top = 2 * Math.floor(own.reduce((least, { box }) => Math.min(least, box.top), Infinity) / 2);
    const right = 2 * Math.ceil(own.reduce((most, { box }) => Math.max(most, box.right), -Infinity) / 2);
    const bottom = 2 * Math.ceil(own.reduce((most, { box }) => Math.max(most, box.bottom), -Infinity) / 2);
    const ids = new Map(group.entities.map(({ item }, index) => [item.id, index + 1]));
    const isInside = (a: number, b: number) => homeOf.get(a) === key && homeOf.get(b) === key;
    const wires = field.wires?.filter(([a, , b]) => isInside(a, b)).map(([a, from, b, to]): BlueprintWire => [ids.get(a)!, from, ids.get(b)!, to]);
    const power = field.powerConnections?.filter(([a, b]) => isInside(a, b)).map(([a, b]) => [ids.get(a)!, ids.get(b)!] as const);
    const move = <T extends { readonly tx: number; readonly ty: number }>(item: T): T => ({ ...item, tx: item.tx - left, ty: item.ty - top });
    const [column, row] = [key % columns, Math.floor(key / columns)];
    const id = `block-${column + 1}-${row + 1}`;
    return [{
      column, row, tx: left, ty: top, stations: [...new Set(group.entities.flatMap(({ item: { station } }) => station ?? []))],
      blueprint: {
        id, label: id, width: right - left, height: bottom - top, inputs: [], outputs: [],
        entities: group.entities.map(({ item }, index) => ({ ...move(item), id: index + 1 })),
        rails: group.rails.map(({ item }, index) => ({ ...move(item), id: group.entities.length + index + 1 })),
        ...(group.tiles.length && { tiles: group.tiles.map(({ item }) => move(item)) }),
        ...(wires && { wires }), ...(power && { powerConnections: power }),
        snapToGrid: {
          width: pitch, height, absolute: true,
          positionRelativeToGrid: { tx: modulo(left - middle.tx, pitch), ty: modulo(top - middle.ty, height) }
        }
      }
    }];
  });
}

/** Wires of the field between two blocks: `copper` ones the game draws again between the poles, `circuit` ones would be lost. */
export function wiresBetweenBlocks(field: WiredBlueprint, blocks: readonly FieldBlock[]): { copper: number; circuit: number } {
  const isCopper = ([, from]: BlueprintWire) => from >= 5;
  const count = (wires: readonly BlueprintWire[] | undefined, copper: boolean) => wires?.filter((wire) => isCopper(wire) === copper).length ?? 0;
  const lost = (copper: boolean) => count(field.wires, copper) - blocks.reduce((sum, { blueprint }) => sum + count(blueprint.wires, copper), 0);
  const power = (field.powerConnections?.length ?? 0) - blocks.reduce((sum, { blueprint }) => sum + (blueprint.powerConnections?.length ?? 0), 0);
  return { copper: lost(true) + power, circuit: lost(false) };
}
