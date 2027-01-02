import type { CityBlockPlanIssueCode } from '@fbs/engine';
import { kindMessages, type Dictionary } from '../../i18n/locale';
import { itemName, interpolate, type Locale } from '../../i18n/translate';
import { parseDetailCode } from './details';
import english from '../../i18n/locales/en/rail';

/**
 * Texts of the `rail` kind. `issue.<CODE>` keys are codes of the planner (`PLAN_*`), network (`NETWORK_*`), workshop block
 * (`MODULE_*`), train balance (`TRAIN_*`) and the request's own codes (`RAIL_*`), among them refusal details with
 * substitutions (`details.ts`). The other codes (railway and factory validation) are shown with engine text.
 */
export const railIssueCodes = [
  'PLAN_TARGET', 'PLAN_CYCLE', 'PLAN_BLOCK', 'PLAN_TOO_LARGE', 'PLAN_CONSTRAINT', 'PLAN_BYPRODUCT', 'PLAN_SLOW_TOUR', 'PLAN_TOUR_LOADS', 'PLAN_STOPS', 'PLAN_NETWORK',
  'NETWORK_MODULES', 'NETWORK_DRIVE', 'NETWORK_BELT_TIER', 'NETWORK_DUPLICATE_STOP', 'NETWORK_STATION', 'NETWORK_FIELD', 'NETWORK_PLACEMENT', 'NETWORK_LINK', 'NETWORK_SEED',
  'MODULE_NO_FACTORY', 'MODULE_STATIONS', 'MODULE_SIDING_LOAD', 'MODULE_FACTORY_SIZE', 'MODULE_STACK_SIZE', 'MODULE_ROUTING',
  'MODULE_BUFFER_SHORT', 'MODULE_LAYOUT_SIDING', 'MODULE_LAYOUT_YARD',
  'TRAIN_SUPPLY_SHORT', 'TRAIN_NO_FUEL_DEPOT', 'TRAIN_STATION_OVERLOADED', 'TRAIN_FUEL_RANGE', 'TRAIN_DEADLOCK_RISK',
  'TRAIN_PLACES_SHORT', 'TRAIN_TOUR_RESERVE', 'TRAIN_TOUR_CHAIN', 'TRAIN_BELT_FULL', 'STEADY_STATE_UNCONVERGED',
  'RAIL_PRESET', 'RAIL_UNKNOWN_ITEM', 'RAIL_NOT_PRODUCIBLE', 'RAIL_RATE', 'RAIL_DATA', 'RAIL_SPLIT', 'RAIL_MORE_FIELDS', 'RAIL_NO_RATE', 'RAIL_NO_BLOCK', 'RAIL_SPARSE_FIELD', 'RAIL_BLOCK_SIZE', 'RAIL_BLOCK_SMALL', 'RAIL_BLOCK_TIGHT', 'RAIL_SHAPE_TIGHT', 'RAIL_BRIDGE_ITEM',
  'RAIL_DETAIL_ITEM', 'RAIL_DETAIL_BLOCK_RATE', 'RAIL_DETAIL_COUNT', 'RAIL_DETAIL_TRAINS', 'RAIL_DETAIL_FITS', 'RAIL_DETAIL_SIDES', 'RAIL_DETAIL_SMALLEST', 'RAIL_DETAIL_PART', 'RAIL_DETAIL_KEPT', 'RAIL_DETAIL_IMPORT', 'RAIL_SMALLER_FIELD', 'RAIL_DETAIL_READY', 'RAIL_DETAIL_OWN', 'RAIL_KEPT', 'RAIL_IMPORTS', 'RAIL_READY', 'RAIL_IN_PARTS', 'RAIL_INPUT_FLUID', 'RAIL_INPUT_PRODUCT', 'SUPPLIED_ITEM_UNUSED'
] as const;

type RailIssueKey = `issue.${typeof railIssueCodes[number]}`;
export type RailMessages = Readonly<Record<string, string>> & Readonly<Record<RailIssueKey | `issue.${CityBlockPlanIssueCode}`, string>>;

/** A dictionary that answers an `issue.<CODE>:<JSON>` key (`details.ts`) with the code's text, item name and number in the site language. */
function withDetails(messages: Dictionary, locale: Locale): Dictionary {
  const number = new Intl.NumberFormat(locale, { maximumSignificantDigits: 6 });
  return new Proxy(messages, {
    get(target, key) {
      const detail = typeof key === 'string' && key.startsWith('issue.') ? parseDetailCode(key.slice('issue.'.length)) : undefined;
      if (!detail) return Reflect.get(target, key) as unknown;
      const shown = Object.entries(detail.params).map(([name, value]) => [name, typeof value === 'number' ? number.format(value) : itemName(locale, value)]);
      return interpolate(target[`issue.${detail.code}`]!, Object.fromEntries(shown) as Record<string, string>);
    }
  });
}

export const railMessages = kindMessages('rail', english, withDetails);
