import { existsSync } from 'node:fs';
import path from 'node:path';
import { FactorioNotFoundError, locateFactorio } from '../../ingame-verify/src/factorio.js';

/**
 * The `data` folder of the game: of `--game`, or of `FACTORIO_PATH`, or of the game found as the in-game stand finds it.
 * Only files are read here, so a named folder needs no game binary for this system.
 */
export function locateGameData(named?: string, env: NodeJS.ProcessEnv = process.env): string {
  const chosen = named?.trim() || env.FACTORIO_PATH?.trim();
  if (chosen && existsSync(path.join(chosen, 'data', 'base', 'info.json'))) return path.resolve(chosen, 'data');
  try {
    return locateFactorio({ ...env, FACTORIO_PATH: chosen }).dataDir;
  } catch (error) {
    if (!(error instanceof FactorioNotFoundError)) throw error;
    throw new FactorioNotFoundError(chosen
      ? `There is no Factorio in "${chosen}" (${named?.trim() ? '--game' : 'FACTORIO_PATH'}). Give the folder of the game, the one with "data" and "bin" in it`
      : 'Factorio not found in the usual folders. Give the folder of the game with --game "<folder>" or FACTORIO_PATH');
  }
}

/** The same for a command: a game that is not there is a plain message, not a stack trace. */
export function gameDataOrExit(named?: string): string {
  try {
    return locateGameData(named);
  } catch (error) {
    if (!(error instanceof FactorioNotFoundError)) throw error;
    console.error(error.message);
    return process.exit(1);
  }
}
