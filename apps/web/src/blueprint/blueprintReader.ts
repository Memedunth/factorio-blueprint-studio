import { buildingFootprints, upgradeLadder } from '@fbs/data';
import { analyseBlueprint, renameSiteEntities, ResearchState, upgradeBlueprint } from '@fbs/engine';
import type { BaseAnswer, BlueprintAnalysis, BlueprintUpgrade, SiteBlueprintDTO, UpgradeGoal } from '@fbs/engine';
import { loadGameCatalog } from '../catalog/gameDataId';
import type { GameDataId } from '../catalog/gameDataId';
import type { PastedSource } from '../map/PasteBlueprint';

export type Answers = Readonly<Record<string, BaseAnswer>>;

/** What the player wants to raise in the blueprint that is already analysed. */
export interface UpgradeRequest {
  readonly before: BlueprintAnalysis;
  /** The string the player pasted: the answer is the same string with new names. */
  readonly source: PastedSource;
  readonly goal: UpgradeGoal;
  readonly productId?: string;
  readonly areFeedsRaised: boolean;
  /** Whose ladder and technologies count. */
  readonly game: GameDataId;
  /** Science packs of the player; without them everything is researched. */
  readonly sciencePacks?: readonly string[];
}

/** A finished upgrade and the string to paste into the game. */
export interface UpgradeAnswer { readonly upgrade: BlueprintUpgrade; readonly text: string }

export interface AnalysisTask {
  readonly blueprint: SiteBlueprintDTO;
  readonly answers: Answers;
  /** With it the answer is the upgrade, not the analysis. */
  readonly upgrade?: UpgradeRequest;
}
export type AnalysisWorkerRequest = AnalysisTask & { readonly id: number };

/** How many times the rates are calculated so far, and the best rate found. */
export interface UpgradeProgress { readonly count: number; readonly ratePerSecond: number }
export type AnalysisAnswer = { readonly analysis: BlueprintAnalysis } | UpgradeAnswer | { readonly message: string };
export type AnalysisWorkerResponse = { readonly id: number } & (AnalysisAnswer | { readonly progress: UpgradeProgress });

/** The Worker side. Space Age data know everything of the base game too, so the blueprint does not have to say what it is from. */
export async function answerAnalysis({ id, blueprint, answers, upgrade: request }: AnalysisWorkerRequest, onProgress?: (progress: UpgradeProgress) => void): Promise<AnalysisWorkerResponse> {
  try {
    const catalog = await loadGameCatalog('space-age');
    const input = { blueprint, catalog, footprints: buildingFootprints, recipes: catalog.listRecipes(), answers };
    if (!request) return { id, analysis: analyseBlueprint(input) };
    const { source, game, sciencePacks, ...rest } = request;
    const own = await loadGameCatalog(game);
    const research = new ResearchState(own, sciencePacks);
    const upgrade = upgradeBlueprint({
      ...input, ...rest, ladder: upgradeLadder(own.dataset), isResearched: (prototypeId) => research.entityGap(prototypeId) === undefined,
      onReading: (count, ratePerSecond) => onProgress?.({ count, ratePerSecond })
    });
    return { id, upgrade, text: renameSiteEntities(source.text, source.page, upgrade.names) };
  } catch (error) {
    return { id, message: error instanceof Error ? error.message : String(error) };
  }
}
