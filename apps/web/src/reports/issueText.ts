import type { ValidationIssue } from '@fbs/ir';
import type { MessageKey } from '../i18n/messages';
import type { MessageParams, Translator } from '../i18n/translate';

/**
 * Trace diagnostic text in the interface language. Level (`severity`) and content come from the diagnostic itself: the code's
 * template gets values from the engine's English message (IDs of items, recipes, technologies and numbers), because
 * `ValidationIssue` has no separate fields for them. A code without a template, or a message the template does not
 * recognise (the engine changed the wording), is shown with engine text rather than an empty line.
 */

type Name = 'item' | 'recipe' | 'technology' | 'block';
/** A value from a message: an ID to be named, a comma-separated ID list, a number, text as is (unknown ID) or a ready phrase. */
type Value = { name: Name; id: string } | { name: Name; list: readonly string[] } | { number: string } | { raw: string } | { message: MessageKey };

interface IssueTemplate {
  /** Text template; a function when the text depends on the diagnostic level. */
  key: MessageKey | ((issue: ValidationIssue) => MessageKey);
  parse(message: string): Readonly<Record<string, Value>> | undefined;
}

/** Several wordings of one code: the first that recognised the message. */
type IssueTemplates = IssueTemplate | readonly IssueTemplate[];

/** A message without values: the code itself says everything. */
const fixedText = (code: string): [string, IssueTemplate] => [code, { key: `issue.${code}` as MessageKey, parse: () => ({}) }];

const id = (name: Name, value: string | undefined): Value => ({ name, id: value ?? '' });
const num = (value: string | undefined): Value => ({ number: value ?? '' });
const list = (name: Name, value: string | undefined): Value => ({ name, list: (value ?? '').split(',').map((part) => part.trim()).filter(Boolean) });
const ID = '([a-z0-9][a-z0-9_-]*)';
const NUMBER = '(-?[0-9][0-9.e+-]*|NaN|-?Infinity)';

/** Freshness check advice: a single factory is advised only where it can be composed. */
const freshnessAdvice = (advice: string | undefined): Value =>
  ({ message: advice?.includes('compact factory') ? 'issue.freshnessAdvice.compact' : 'issue.freshnessAdvice.other' });

function matcher(pattern: string, build: (groups: string[]) => Readonly<Record<string, Value>>) {
  const regex = new RegExp(`^${pattern}$`);
  return (message: string) => {
    const match = regex.exec(message);
    return match ? build(match.slice(1)) : undefined;
  };
}

const supplied = (code: string, pattern: string): [string, IssueTemplate] =>
  [code, { key: `issue.${code}` as MessageKey, parse: matcher(pattern, ([item]) => ({ item: id('item', item) })) }];

export const issueTemplates: ReadonlyMap<string, IssueTemplates> = new Map<string, IssueTemplates>([
  ['NO_BUILDABLE_BLOCKS', {
    key: 'issue.NO_BUILDABLE_BLOCKS',
    parse: matcher('Production intent has no buildable blocks \\(([^)]*)\\)', ([items]) => ({ items: list('item', items) }))
  }],
  ['NO_STAMP_SUPPORTS_BLOCK', {
    key: 'issue.NO_STAMP_SUPPORTS_BLOCK',
    parse: matcher(`No stamp supports block ${ID}`, ([block]) => ({ recipe: id('block', block) }))
  }],
  ['BEACON_DENSITY_FALLBACK', [{
    key: 'issue.BEACON_DENSITY_FALLBACK.uses',
    parse: matcher(`${ID} uses ([0-9]+) beacon\\(s\\): no exact-coverage row with ([0-9]+) .*`,
      ([recipe, used, requested]) => ({ recipe: id('recipe', recipe), used: num(used), requested: num(requested) }))
  }, {
    key: 'issue.BEACON_DENSITY_FALLBACK.steppedDown',
    parse: matcher('.* stepped down from ([0-9]+) to ([0-9]+) beacon\\(s\\): .*', ([requested, used]) => ({ requested: num(requested), used: num(used) }))
  }]],
  ['STEADY_STATE_SHORTFALL', [{
    key: 'issue.STEADY_STATE_SHORTFALL.output',
    parse: matcher(`Steady-state output ${ID} delivers ${NUMBER} of ${NUMBER}/s .*`,
      ([item, actual, plan]) => ({ item: id('item', item), actual: num(actual), plan: num(plan) }))
  }, {
    key: 'issue.STEADY_STATE_SHORTFALL.recipe',
    parse: matcher(`Steady-state ${ID} produces ${NUMBER} of ${NUMBER}/s .*`,
      ([recipe, actual, plan]) => ({ recipe: id('recipe', recipe), actual: num(actual), plan: num(plan) }))
  }]],
  fixedText('STEADY_STATE_UNCONVERGED'),
  ['LANE_STARVATION', {
    key: 'issue.LANE_STARVATION',
    parse: matcher(`Machine #([0-9]+) receives ${NUMBER} of ${NUMBER} ${ID}/s .*`,
      ([machine, actual, plan, item]) => ({ machine: { raw: machine ?? '' }, actual: num(actual), plan: num(plan), item: id('item', item) }))
  }],
  ['LANE_OVERLOAD', {
    key: 'issue.LANE_OVERLOAD',
    parse: matcher(`(?:Left|Right) lane carries ${NUMBER} items/s of (.*) \\(lane limit ${NUMBER}\\)`,
      ([actual, items, limit]) => ({ actual: num(actual), items: list('item', items), limit: num(limit) }))
  }],
  ['THROUGHPUT_PIPE_SEGMENT', {
    key: 'issue.THROUGHPUT_PIPE_SEGMENT',
    parse: matcher('Fluid segment spans ([0-9]+) × ([0-9]+) tiles \\(limit ([0-9]+) × [0-9]+\\)',
      ([width, height, limit]) => ({ width: num(width), height: num(height), limit: num(limit) }))
  }],
  ['HEATING_COVERAGE', [{
    key: 'issue.HEATING_COVERAGE.range', parse: matcher('Entities outside heating range', () => ({}))
  }, {
    key: 'issue.HEATING_COVERAGE.power',
    parse: matcher(`Heat network delivers ${NUMBER} of ${NUMBER} kW.*`, ([actual, plan]) => ({ actual: num(actual), plan: num(plan) }))
  }]],
  ['POWER_COVERAGE', {
    key: 'issue.POWER_COVERAGE',
    parse: matcher(`Entity #[0-9]+ \\(${ID}\\) is outside electric pole coverage`, ([entity]) => ({ entity: id('item', entity) }))
  }],
  fixedText('COMPACT_ROUTING_BUDGET'),
  fixedText('COMPACT_ROUTING_UNREACHABLE'),
  ['SPOILAGE_STEP_NOT_BUILT', {
    key: ({ severity }) => severity === 'error' ? 'issue.SPOILAGE_STEP_NOT_BUILT.error' : 'issue.SPOILAGE_STEP_NOT_BUILT.warning',
    parse: matcher(`${ID} spoils into ${ID} at ${NUMBER}/s: about ${NUMBER} ${ID} wait ${NUMBER} s to spoil; .*`,
      ([from, to, rate, count, , seconds]) => ({
        from: id('item', from), to: id('item', to), rate: num(rate), count: num(count), seconds: num(seconds)
      }))
  }],
  ['SPOILAGE_BUFFER_CAPACITY', {
    key: 'issue.SPOILAGE_BUFFER_CAPACITY',
    parse: matcher(`Chest #([0-9]+) cannot buffer ${NUMBER}/s of ${ID}: check storage, input and ${ID} output filter`,
      ([chest, rate, from, to]) => ({ chest: num(chest), rate: num(rate), from: id('item', from), to: id('item', to) }))
  }],
  ['SPOILS_ON_THE_WAY', {
    key: 'issue.SPOILS_ON_THE_WAY',
    parse: matcher(`${ID} spoils on the way to ${ID}: it arrives ${NUMBER} s old, lives ${NUMBER} s, and the machine waits for it ${NUMBER}% of the time\\. (.*)`,
      ([item, recipe, age, life, idle, advice]) => ({ advice: freshnessAdvice(advice), item: id('item', item), recipe: id('recipe', recipe), age: num(age), life: num(life), idle: num(idle) }))
  }],
  ['SPOILABLE_SHORTAGE', {
    key: 'issue.SPOILABLE_SHORTAGE',
    parse: matcher(`${ID} waits for ${ID} ${NUMBER}% of the time: .* spoils in ${NUMBER} s\\. (.*)`,
      ([recipe, item, idle, life, advice]) => ({ advice: freshnessAdvice(advice), recipe: id('recipe', recipe), item: id('item', item), idle: num(idle), life: num(life) }))
  }],
  ['SPOILAGE_CLOGS_MACHINE', {
    key: 'issue.SPOILAGE_CLOGS_MACHINE',
    parse: matcher(`${ID} spoils inside the ${ID} machine \\(it lives ${NUMBER} s\\) .*`,
      ([item, recipe, life]) => ({ item: id('item', item), recipe: id('recipe', recipe), life: num(life) }))
  }],
  ['SPOILABLE_LOOP_STOPS', {
    key: 'issue.SPOILABLE_LOOP_STOPS',
    parse: matcher(`${ID} stands without ${ID} for up to ${NUMBER} s and its ${ID} lives ${NUMBER} s: (.*)`,
      ([recipe, fuel, gap, item, life, advice]) => ({ advice: freshnessAdvice(advice), recipe: id('recipe', recipe), fuel: id('item', fuel), gap: num(gap), item: id('item', item), life: num(life) }))
  }],
  ['RATE_RAISED_TO_LIVE', {
    key: 'issue.RATE_RAISED_TO_LIVE',
    parse: matcher(`A factory for (.+) is expected to stop in the game: .* This one makes (.+): supply it .*`,
      ([asked, made]) => {
        const rates = (text: string | undefined) => (text ?? '').split(', ').map((part) => part.split('/s ')[0]).join(', ');
        const items = (asked ?? '').split(', ').map((part) => part.split('/s ')[1]).join(',');
        return { items: list('item', items), asked: { raw: rates(asked) }, made: { raw: rates(made) } };
      })
  }],
  ['FRESHNESS_NOT_CHECKED', { key: 'issue.FRESHNESS_NOT_CHECKED', parse: () => ({}) }],
  ['CATALYST_GROSS_PORTS', {
    key: 'issue.CATALYST_GROSS_PORTS',
    parse: matcher(`${ID} exposes gross catalyst ports \\(([^)]*)\\); connect an external loop with starter catalyst(?: \\(loop not closed: .*\\))?`,
      ([recipe, items]) => ({ recipe: id('recipe', recipe), items: list('item', items) }))
  }],
  ['TECHNOLOGY_LEVEL_UNKNOWN', {
    key: 'issue.TECHNOLOGY_LEVEL_UNKNOWN',
    parse: matcher(`Unknown technology in the technology levels: ${ID}; its level is ignored`,
      ([technology]) => ({ technology: { raw: technology ?? '' } }))
  }],
  ['TECHNOLOGY_LEVEL_INVALID', {
    key: 'issue.TECHNOLOGY_LEVEL_INVALID',
    parse: matcher(`Technology ${ID} cannot have level (.+): levels are whole numbers from 0`,
      ([technology, level]) => ({ technology: id('technology', technology), level: num(level) }))
  }],
  ['TECHNOLOGY_LEVEL_ABOVE_MAXIMUM', {
    key: 'issue.TECHNOLOGY_LEVEL_ABOVE_MAXIMUM',
    parse: matcher(`Technology ${ID} has at most ([0-9]+) level\\(s\\), the request gives (.+)`,
      ([technology, max, level]) => ({ technology: id('technology', technology), max: num(max), level: num(level) }))
  }],
  ['FACTORY_SPLIT', {
    key: 'issue.FACTORY_SPLIT', parse: matcher('.*: the book holds ([0-9]+) equal factories .*', ([count]) => ({ count: num(count) }))
  }],
  ['FACTORY_SPLIT_BLOCKS', { key: 'issue.FACTORY_SPLIT_BLOCKS', parse: () => ({}) }],
  ['COPRODUCT_OUTLET', [{
    key: 'issue.COPRODUCT_OUTLET.solid',
    parse: matcher(`Surplus ${ID} has to be taken away: (.+) makes it together with .*`,
      ([item, recipes]) => ({ item: id('item', item), recipe: list('recipe', recipes) }))
  }, {
    key: 'issue.COPRODUCT_OUTLET.leftover',
    parse: matcher(`Surplus ${ID} has to be taken away: it uses up what comes with (.+), which the factory needs .*`,
      ([item, needed]) => ({ item: id('item', item), needed: list('item', needed) }))
  }]],
  ['COPRODUCT_NO_OUTLET', {
    key: 'issue.COPRODUCT_NO_OUTLET',
    parse: matcher(`${ID} from (.+) has no way out: .*`, ([item, recipes]) => ({ item: id('item', item), recipe: list('recipe', recipes) }))
  }],
  ['STEADY_STATE_DISPUTED', { key: 'issue.STEADY_STATE_DISPUTED', parse: () => ({}) }],
  supplied('SUPPLIED_ITEM_UNKNOWN', `Supplied item ${ID} is unknown to the catalog`),
  supplied('SUPPLIED_ITEM_IS_TARGET', `${ID} is both a production target and a supplied item`),
  supplied('SUPPLIED_FLUID_UNSUPPORTED', `Supplied item ${ID} is a fluid: only solid items can be supplied`),
  supplied('SUPPLIED_MATERIAL_UNSUPPORTED', `Supplied item ${ID} must have normal quality and no temperature`),
  supplied('SUPPLIED_ITEM_DUPLICATE', `Supplied item ${ID} is listed more than once`),
  supplied('SUPPLIED_ITEM_UNUSED', `Supplied item ${ID} is not used by the production plan`)
]);

/** Diagnostic text in the translator's language; without a template or with an unrecognised message, the engine message. */
export function issueText(issue: ValidationIssue, i18n: Pick<Translator, 't' | 'item' | 'recipe' | 'technology' | 'number'>): string {
  const known = issueTemplates.get(issue.code);
  const candidates: readonly IssueTemplate[] = known === undefined ? [] : 'parse' in known ? [known] : known;
  let template: IssueTemplate | undefined;
  let values: Readonly<Record<string, Value>> | undefined;
  for (const candidate of candidates) {
    values = candidate.parse(issue.message);
    template = candidate;
    if (values) break;
  }
  if (!template || !values) return issue.message;
  // A block usually has a recipe ID; the rest (`block-3`) are shown as is.
  const name = (kind: Name, value: string) => i18n[kind === 'block' ? 'recipe' : kind](value);
  const params: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(values)) {
    if ('message' in value) {
      params[key] = i18n.t(value.message);
    } else if ('raw' in value) {
      params[key] = value.raw;
    } else if ('number' in value) {
      const parsed = Number(value.number);
      params[key] = /^-?[0-9]/.test(value.number) && Number.isFinite(parsed) ? i18n.number(parsed) : value.number;
    } else if ('list' in value) {
      params[key] = value.list.map((entry) => name(value.name, entry)).join(', ');
    } else {
      params[key] = name(value.name, value.id);
    }
  }
  const key = typeof template.key === 'function' ? template.key(issue) : template.key;
  return i18n.t(key, params as MessageParams);
}
