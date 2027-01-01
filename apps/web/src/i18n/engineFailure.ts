import type { Translator } from './translate';

/** What a JavaScript engine says when a list or a text grows beyond what it holds: nothing that a player can use. */
const outOfSpace = /(?:Map|Set) maximum size exceeded|Invalid (?:array|string) length|Array buffer allocation failed|(?:allocation size overflow|out of memory)/i;

/** One sentence for a failure of the engine without a diagnostic of its own. */
export const engineFailureText = (t: Translator['t'], message: string): string =>
  outOfSpace.test(message) ? t('error.tooLarge') : t('error.engine', { message });
