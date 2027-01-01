import { isScienceItem as isVanillaScience } from '../catalog/gameCatalog';
import type { Translator } from '../i18n/translate';
import type { MessageKey } from '../i18n/messages';

/** Flow rate for reports: science in SPM, the rest in items or units per second. */
export function rateText(
  i18n: Pick<Translator, 't' | 'number'>, itemId: string, ratePerSec: number, isFluid: boolean,
  isScienceItem: (id: string) => boolean = isVanillaScience
): string {
  if (isScienceItem(itemId)) return i18n.t('unit.spm', { value: i18n.number(round(ratePerSec * 60)) });
  return `${i18n.number(round(ratePerSec))} ${i18n.t(isFluid ? 'unit.fluid' : 'unit.items')}`;
}

/** Rounding for reports: item counts need no more than three decimals. */
export function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export const sideKey = (side: 'N' | 'E' | 'S' | 'W'): MessageKey => `side.${side}`;

/** Three decimals, and three significant digits for values up to one: 0.0006/s becomes neither 0.001 nor zero. */
export const shortRate = (value: number): number => (value < 1 ? Number(value.toPrecision(3)) : Math.round(value * 1000) / 1000);
