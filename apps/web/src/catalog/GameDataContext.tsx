import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import { baseGameData } from './gameData';
import type { GameData } from './gameData';

/**
 * The data set the belt factory works with: form, item picker, constraints, reports and blueprints. Without a provider it is
 * the base game, so factory kinds, the library and tests outside it see vanilla.
 */
export interface GameDataContextValue {
  game: GameData;
  /** Space Age surface of the request; `undefined` in the base game. */
  surfaceId?: string;
  /** Items imported from other planets. */
  suppliedItems?: readonly string[];
  /** What the surface produces (including imports); without the field there is no surface and the choice is not restricted. */
  producible?: ReadonlySet<string>;
}

const GameDataContext = createContext<GameDataContextValue>({ game: baseGameData });

export function GameDataProvider({ value, children }: { value: GameDataContextValue; children: ReactNode }) {
  return <GameDataContext.Provider value={value}>{children}</GameDataContext.Provider>;
}

export function useGameDataContext(): GameDataContextValue {
  return useContext(GameDataContext);
}

export function useGameData(): GameData {
  return useContext(GameDataContext).game;
}
