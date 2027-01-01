import { gameDataIds } from '../catalog/gameDataId';
import type { GameDataId } from '../catalog/gameDataId';
import type { KindModule } from './useKindModule';

/** In the storage of the browser: the last choice of all. */
const lastKey = 'fbs.gameData';
/** In the storage of the tab: the choice made in one kind. The next visit begins with the last one everywhere. */
const keyOf = (kind: string) => `${lastKey}.${kind}`;

/** The data set the form of a kind begins with: chosen there or, until then, chosen last in another kind. */
export function chosenGame(kind: string): GameDataId | undefined {
  try {
    const chosen = sessionStorage.getItem(keyOf(kind)) ?? localStorage.getItem(lastKey);
    return gameDataIds.find((id) => id === chosen);
  } catch {
    return undefined;
  }
}

export function rememberGame(kind: string, game: GameDataId): void {
  try {
    sessionStorage.setItem(keyOf(kind), game);
    localStorage.setItem(lastKey, game);
  } catch {
    // Blocked storage: every kind keeps asking.
  }
}

/** For a player who starts again: `forgetSettings` drops the last choice with the other options. */
export function forgetGames(): void {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(lastKey)) sessionStorage.removeItem(key);
  } catch {
    // Blocked storage holds no choice.
  }
}

/** The request with the chosen data set, unless that would lose something the player has filled in. */
export function withChosenGame<Request>({ engine, ui }: KindModule, request: Request): Request {
  const next = chosenGame(engine.id);
  const now = engine.gameData?.(request) ?? 'base';
  if (!ui.changeGameData || next === undefined || next === now) return request;
  const changed = ui.changeGameData(request, next);
  const record = (value: unknown) => JSON.stringify(engine.encode(value));
  return record(ui.changeGameData(changed, now)) === record(request) ? changed as Request : request;
}
