import { decodeBlueprintJson, encodeBlueprintJson, engineString } from '@fbs/engine';
import type { ExportArtifact } from '@fbs/ir';

/**
 * The string of an artifact as it was before blueprints got names for the player (engine version 0.2.0). Hashes that were
 * recorded for a layout stay valid with it, so a new name does not hide a change of the buildings.
 */
export function engineArtifactString({ mode, blocks, blueprintString }: ExportArtifact): string {
  if (mode !== 'blueprint-book') return engineString(blocks[0]!);
  const { blueprint_book: book } = decodeBlueprintJson(blueprintString) as { blueprint_book: object };
  return encodeBlueprintJson({ blueprint_book: {
    ...book, label: blocks.length === 1 ? blocks[0]!.spatial.label : 'Factory', blueprints: blocks.map((block, index) => ({ index, ...decodeBlueprintJson(engineString(block)) }))
  } });
}

/** The string of any blueprint without its label and description: what stays the same when only the names change. */
export function unnamedString(blueprintString: string): string {
  const { blueprint } = decodeBlueprintJson(blueprintString) as { blueprint: object };
  return encodeBlueprintJson({ blueprint: { ...blueprint, label: undefined, description: undefined } });
}
