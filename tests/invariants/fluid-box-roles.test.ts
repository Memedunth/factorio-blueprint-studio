import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, loadSpaceAgeDataset, VanillaCatalog, vanillaDataset } from '@fbs/data';
import type { CatalogDataset, DatasetCatalog } from '@fbs/data';

/**
 * The role of a fluid box of a crafting machine with a two-way connection is taken from the box `production`.
 * Vanilla has no such machines, so every port of every vanilla entity has the role of the connection's `flow`.
 * In Space Age only the electromagnetic plant is affected.
 */
function changedPorts(dataset: CatalogDataset, catalog: DatasetCatalog): Record<string, string[]> {
  const changed: Record<string, string[]> = {};
  for (const entity of dataset.entities) {
    const flows = (entity.fluidBoxes ?? []).flatMap(({ connections }) => connections.map(({ flow }) => flow));
    const boxes = catalog.getEntity(entity.id).fluidBoxes ?? [];
    if (boxes.length === 0) continue;
    const roles = boxes.map(({ role }) => role);
    if (roles.join() !== flows.join()) changed[entity.id] = boxes.map(({ side, role }) => `${side}:${role}`);
  }
  return changed;
}

describe('fluid box roles of crafting machines', () => {
  it('vanilla: every fluid box keeps the flow of its connection', () => {
    expect(changedPorts(vanillaDataset, new VanillaCatalog())).toEqual({});
  });

  it('Space Age: only the electromagnetic plant takes the production type of its boxes', async () => {
    const dataset = await loadSpaceAgeDataset();
    expect(changedPorts(dataset, await loadSpaceAgeCatalog())).toEqual({
      'electromagnetic-plant': ['W:input', 'E:input', 'S:output', 'N:output']
    });
  });
});
