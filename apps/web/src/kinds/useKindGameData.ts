import { useEffect, useState } from 'react';
import { baseGameData, loadGameData } from '../catalog/gameData';
import type { GameData, GameDataId } from '../catalog/gameData';
import type { GameDataLoad } from '../components/GameDataSwitch';

/**
 * Game data set for a kind's form or result. The base game at once; Space Age loads as a lazy chunk on the first request and
 * is then taken from the same cache (`loadGameData`). While the set loads there is no `game`.
 */
export function useKindGameData(id: GameDataId): { game?: GameData; load?: GameDataLoad } {
  const [loaded, setLoaded] = useState<GameData>();
  const [error, setError] = useState<{ id: GameDataId; message: string }>();
  useEffect(() => {
    if (id === 'base') return;
    let live = true;
    loadGameData(id).then(
      (game) => live && setLoaded(game),
      (failure: unknown) => live && setError({ id, message: failure instanceof Error ? failure.message : String(failure) })
    );
    return () => {
      live = false;
    };
  }, [id]);
  if (id === 'base') return { game: baseGameData };
  if (loaded?.id === id) return { game: loaded };
  return { load: error?.id === id ? { status: 'error', message: error.message } : { status: 'loading' } };
}
