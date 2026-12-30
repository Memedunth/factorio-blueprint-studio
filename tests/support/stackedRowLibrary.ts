import { rowLibrary } from '@fbs/engine';
import type { RowLibrary } from '@fbs/engine';

/**
 * Row library before dense factories: only recorded stacks and whole rows. It is used to check what the engine builds
 * from workshops (planner, stacks of copies, columns); with the full library the same requests return a ready dense
 * record (`row-dense-candidates.test.ts`).
 */
export const stackedRowLibrary: RowLibrary = {
  ...rowLibrary, entries: rowLibrary.entries.flatMap(({ unitOnly: _, ...entry }) => (entry.factory?.columns ? [] : [entry]))
};
