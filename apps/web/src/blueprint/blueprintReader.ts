import { buildingFootprints } from '@fbs/data';
import { analyseBlueprint } from '@fbs/engine';
import type { BaseAnswer, BlueprintAnalysis, SiteBlueprintDTO } from '@fbs/engine';
import { loadGameCatalog } from '../catalog/gameDataId';

export type Answers = Readonly<Record<string, BaseAnswer>>;

export interface AnalysisWorkerRequest {
  readonly id: number;
  readonly blueprint: SiteBlueprintDTO;
  readonly answers: Answers;
}

export type AnalysisWorkerResponse = { readonly id: number } & ({ readonly analysis: BlueprintAnalysis } | { readonly message: string });

/** The Worker side. Space Age data know everything of the base game too, so the blueprint does not have to say what it is from. */
export async function answerAnalysis({ id, blueprint, answers }: AnalysisWorkerRequest): Promise<AnalysisWorkerResponse> {
  try {
    const catalog = await loadGameCatalog('space-age');
    return { id, analysis: analyseBlueprint({ blueprint, catalog, footprints: buildingFootprints, recipes: catalog.listRecipes(), answers }) };
  } catch (error) {
    return { id, message: error instanceof Error ? error.message : String(error) };
  }
}
