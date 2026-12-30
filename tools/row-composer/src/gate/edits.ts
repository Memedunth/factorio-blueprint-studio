import type { WiredBlueprint } from '@fbs/engine';
import type { BlueprintWire, PlacedEntity } from '@fbs/ir';

/**
 * Blueprint edits for set P1b: runs that test the copy independence criterion itself, not the strategy. Such blueprints
 * never go into `verifiedRows`. An edit is data only (JSON in `matrix.json`), so `buildRun` reproduces the same bytes
 * from the matrix.
 *
 * `shift` moves the factory relative to the 32×32 chunks. The stand (`control.lua`, `placement_bounds`) builds the
 * blueprint without grid snapping at point (0, 0), and the game places it so that the offset between blueprint tiles and
 * the world is (−⌊W/2⌋, −⌊H/2⌋) over the entity bounds: all 130 runs of the stand campaign stood that way
 * (`result.json`, field `offset`). An empty wooden chest in row `H − 1 + 2·shift` extends the bounds down by `2·shift`
 * rows, so the factory sits `shift` tiles higher: offset (−⌊W/2⌋, −⌊H/2⌋ − shift). The width does not change: ports are
 * on the west and east edges and the stand requires a port to lie on the perimeter (`job.ts`, `describePort`), so the
 * shift is vertical only. The chest has no power, port or recipe and stands at least `2·shift − 1` empty rows from the
 * factory: no inserter reaches it, and the stand counts it as an ordinary entity (the number of imported and placed
 * entities grows by one).
 */

export const MARKER = 'wooden-chest';

export interface RunEdit {
  /** Upward shift of the factory relative to chunks, tiles (marker chest below the blueprint). */
  shift?: number;
  /** Entities on top of the assembled blueprint; ids follow the largest existing one, in order. */
  add?: Array<Omit<PlacedEntity, 'id'>>;
  /** Wires between added entities: indices in `add` and connectors (as `BlueprintWire`). */
  wires?: Array<[from: number, fromConnector: number, to: number, toConnector: number]>;
  /** Copper wire from an added pole (index in `add`) to an existing blueprint pole (id). */
  copper?: Array<[added: number, existing: number]>;
  /** Validator error codes the edit introduces on purpose (artificial coupling). */
  allowed?: string[];
}

/** Blueprint with the edit and the id of the marker chest, if any. */
export function applyEdit(blueprint: WiredBlueprint, edit: RunEdit | undefined): { blueprint: WiredBlueprint; marker?: number } {
  if (!edit) return { blueprint };
  const first = Math.max(...blueprint.entities.map(({ id }) => id)) + 1;
  const added = (edit.add ?? []).map((entity, index): PlacedEntity => ({ ...entity, id: first + index }));
  const id = (index: number) => {
    if (!added[index]) throw new Error(`Edit refers to added entity ${index} of ${added.length}`);
    return added[index].id;
  };
  const wires: BlueprintWire[] = (edit.wires ?? []).map(([from, a, to, b]) => [id(from), a, id(to), b]);
  const copper = (edit.copper ?? []).map(([from, to]): [number, number] => {
    if (!blueprint.entities.some((entity) => entity.id === to)) throw new Error(`Edit wires a pole to missing entity ${to}`);
    return [id(from), to];
  });
  for (const entity of added) {
    if (entity.tx < 0 || entity.ty < 0 || entity.tx >= blueprint.width || entity.ty >= blueprint.height) throw new Error(`Added ${entity.prototypeId} at ${entity.tx},${entity.ty} lies outside the blueprint`);
  }
  let result: WiredBlueprint = {
    ...blueprint, entities: [...blueprint.entities, ...added], wires: [...(blueprint.wires ?? []), ...wires],
    powerConnections: [...(blueprint.powerConnections ?? []), ...copper]
  };
  if (!edit.shift) return { blueprint: result };
  if (!Number.isInteger(edit.shift) || edit.shift < 1) throw new Error(`Shift ${edit.shift}: expected a positive whole number of tiles`);
  const marker = first + added.length;
  result = {
    ...result, height: blueprint.height + 2 * edit.shift,
    entities: [...result.entities, { id: marker, prototypeId: MARKER, tx: Math.floor(blueprint.width / 2), ty: blueprint.height - 1 + 2 * edit.shift, dir: 'N' }]
  };
  return { blueprint: result, marker };
}

/** Offset between blueprint tiles and the world that the stand will give (see above). */
export const expectedOffset = (width: number, height: number) => ({ x: -Math.floor(width / 2), y: -Math.floor(height / 2) });

/** Without the marker chest: for the seam check and the copy place key. */
export const withoutMarker = (blueprint: WiredBlueprint, marker: number | undefined): WiredBlueprint =>
  (marker === undefined ? blueprint : { ...blueprint, entities: blueprint.entities.filter(({ id }) => id !== marker) });
