import { buildingFootprints } from '@fbs/data';
import { readBase, siteLayout } from '@fbs/engine';
import type { SiteBlueprintDTO, SiteLayout } from '@fbs/engine';
import { loadGameCatalog } from '../catalog/gameDataId';
import type { BaseWorkerRequest, BaseWorkerResponse } from './baseReader';

interface Drawing { blueprint: SiteBlueprintDTO; layout?: SiteLayout; latest: number }

/** Parsing of the base and blocks on the Worker side: each blueprint arrives once under its key, then only what changed. */
export class SiteReader {
  private readonly drawings = new Map<string, Drawing>();

  constructor(private readonly answer: (message: BaseWorkerResponse) => void) {}

  async read(request: BaseWorkerRequest): Promise<void> {
    const { key, id } = request;
    if (request.type === 'drop') {
      this.drawings.delete(key);
      return;
    }
    const { blueprint, ores, answers, planned, mining } = request;
    const drawing: Drawing = blueprint ? { blueprint, latest: id } : this.drawings.get(key)!;
    this.drawings.set(key, drawing);
    drawing.latest = id;
    try {
      const catalog = await loadGameCatalog('space-age');
      // The player has already changed the answer or removed the blueprint: we count only the latest.
      if (this.drawings.get(key) !== drawing || drawing.latest !== id) return;
      const layout = drawing.layout ??= siteLayout(drawing.blueprint, { catalog, footprints: buildingFootprints });
      this.answer({ key, id, reading: readBase({ blueprint: drawing.blueprint, layout, catalog, recipes: catalog.listRecipes(), ores, answers, planned, ...(mining && { mining }) }) });
    } catch (error) {
      this.answer({ key, id, message: error instanceof Error ? error.message : String(error) });
    }
  }
}
