import type { DatasetCatalog } from '@fbs/data';
import type { BaseAmount, BaseAnswer, BaseInput, BasePlace, BaseReading } from '@fbs/engine';
import { useMemo, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Fold } from '../components/Fold';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import type { BaseState } from './baseReader';

export const inputKeys: Readonly<Record<BaseInput['kind'], MessageKey>> = {
  belt: 'map.input.belt', chest: 'map.input.chest', train: 'map.input.train', drills: 'map.input.drills', robots: 'map.input.robots', fluid: 'map.input.fluid'
};
export const machineKeys: Readonly<Record<Extract<BasePlace, { kind: 'machine' }>['state'], MessageKey>> = {
  works: 'map.machine.works', short: 'map.machine.short', waits: 'map.machine.waits', 'no-recipe': 'map.machine.noRecipe',
  'unknown-recipe': 'map.machine.unknownRecipe', 'nothing-arrives': 'map.machine.nothing', 'unknown-ground': 'map.machine.unknownGround'
};
const shown = 6;

/** Identical chests are one question: a large station has dozens. */
export function groupInputs(inputs: readonly BaseInput[]): BaseInput[][] {
  const groups = new Map<string, BaseInput[]>();
  for (const input of inputs) {
    if (input.status === 'unused') continue;
    const key = input.kind === 'chest' ? `chest:${input.status}:${input.itemIds.join()}:${input.options.join()}` : input.id;
    const group = groups.get(key);
    if (group) group.push(input);
    else groups.set(key, [input]);
  }
  return [...groups.values()].sort((a, b) => Number(b[0]!.status === 'ask') - Number(a[0]!.status === 'ask'));
}

/** Item and rate; fluids have their own unit. */
export function useAmounts(catalog: DatasetCatalog) {
  const { t, item, number } = useI18n();
  return useMemo(() => {
    const fluids = new Set<string>();
    const items = new Set<string>();
    // Research is a recipe in the catalog too, but it has no "item" in the game.
    const real = new Set(catalog.dataset.items.map(({ id }) => id));
    for (const { ingredients, results } of catalog.listRecipes()) for (const { itemId, isFluid } of [...ingredients, ...results]) {
      if (isFluid) fluids.add(itemId);
      else if (real.has(itemId)) items.add(itemId);
    }
    const rate = (value: number) => number(Math.round(value * 100) / 100);
    const unit = (itemId: string) => t(fluids.has(itemId) ? 'unit.fluid' : 'unit.items');
    return {
      rate, unit, items: [...items].map((id) => ({ id, name: item(id) })).sort((a, b) => a.name.localeCompare(b.name)),
      text: ({ itemId, ratePerSecond }: BaseAmount) => `${item(itemId)} ${rate(ratePerSecond)} ${unit(itemId)}`
    };
  }, [catalog, t, item, number]);
}
type Amounts = ReturnType<typeof useAmounts>;

/** The line under the cursor: what a belt carries or a machine makes. */
export function placeLine(place: BasePlace, text: Amounts['text']): string {
  const lists = place.kind === 'belt' ? [mergeLanes(place.lanes)] : place.kind === 'machine' ? [place.gives] : place.kind === 'station' ? [place.unloads, place.loads] : [place.passes];
  return lists.flat().filter(({ ratePerSecond }) => ratePerSecond > 0).slice(0, 3).map(text).join(' · ');
}

const mergeLanes = (lanes: ReadonlyArray<readonly BaseAmount[]>): BaseAmount[] => {
  const all = new Map<string, number>();
  for (const { itemId, ratePerSecond } of lanes.flat()) all.set(itemId, (all.get(itemId) ?? 0) + ratePerSecond);
  return [...all].map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond }));
};

/** What the base does: the chosen building on top, then questions about inputs; the known, summary and caveats in collapsed rows. */
export function BaseSummary({ catalog, state, place, onShow, onAnswer, children }: {
  catalog: DatasetCatalog;
  state: BaseState;
  /** The clicked building; `null` — the click hit the base but not something that carries or produces. */
  place: BasePlace | null | undefined;
  onShow: (input: BaseInput) => void;
  onAnswer: (ids: readonly string[], answer: BaseAnswer | undefined) => void;
  /** Base name and whether its place was found: right under the chosen building. */
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const amounts = useAmounts(catalog);
  const reading = state.status === 'done' ? state.reading : undefined;
  return <>
    {reading && place && <PlaceCard place={place} amounts={amounts} />}
    {children}
    {state.status === 'failed' && <p className="error-text" role="alert">{t('map.readFailed', { message: state.message })}</p>}
    {state.status === 'reading' && <p className="small muted" role="status">{t('map.reading')}</p>}
    {reading && <>
      {!place && <p className="small muted">{t(place === null ? 'map.placeNothing' : 'map.placeHint')}</p>}
      <InputList title={t('map.inputs')} reading={reading} amounts={amounts} onShow={onShow} onAnswer={onAnswer} />
      <Totals reading={reading} amounts={amounts} />
    </>}
  </>;
}

/** Questions about the unknown are visible; what is already known lies in a collapsed row. */
export function InputList({ title, reading, guessed, amounts, onShow, onAnswer }: {
  title: string;
  reading: Pick<BaseReading, 'inputs'>;
  /** Inputs the site named itself by a guess: the player should check them, so they stay visible too. */
  guessed?: ReadonlySet<string>;
  amounts: Amounts;
  onShow: (input: BaseInput) => void;
  onAnswer: (ids: readonly string[], answer: BaseAnswer | undefined) => void;
}) {
  const { t, number } = useI18n();
  const groups = groupInputs(reading.inputs);
  const asked = groups.filter(([first]) => first!.status === 'ask');
  const unsure = groups.filter(([first]) => guessed?.has(first!.id));
  const known = groups.filter((group) => !asked.includes(group) && !unsure.includes(group));
  return <>
    {asked.length > 0 && <>
      <p className="small warning-text" role="status">{t('map.inputsAsk', { count: asked.length })}</p>
      <InputRows groups={asked} amounts={amounts} onShow={onShow} onAnswer={onAnswer} />
    </>}
    {unsure.length > 0 && <>
      <p className="small warning-text" role="status">{t('analysis.guessed', { count: number(unsure.length) })}</p>
      <InputRows groups={unsure} amounts={amounts} onShow={onShow} onAnswer={onAnswer} />
    </>}
    {known.length > 0 && <Fold name={title} value={number(known.length)}>
      <InputRows groups={known} amounts={amounts} onShow={onShow} onAnswer={onAnswer} />
    </Fold>}
  </>;
}

function InputRows({ groups, amounts, onShow, onAnswer }: {
  groups: ReadonlyArray<readonly BaseInput[]>;
  amounts: Amounts;
  onShow: (input: BaseInput) => void;
  onAnswer: (ids: readonly string[], answer: BaseAnswer | undefined) => void;
}) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  return <>
    <ul className="map-inputs">
      {(all ? groups : groups.slice(0, shown)).map((group) => <InputRow key={group[0]!.id} group={group} amounts={amounts} onShow={onShow} onAnswer={onAnswer} />)}
    </ul>
    {groups.length > shown && <button type="button" className="link-button" onClick={() => setAll(!all)}>
      {all ? t('map.inputsLess') : t('map.inputsAll', { count: groups.length })}
    </button>}
  </>;
}

function PlaceCard({ place, amounts }: { place: BasePlace; amounts: Amounts }) {
  const { t, item, recipe, percent } = useI18n();
  const { rate, text, unit } = amounts;
  const list = (label: string, entries: readonly BaseAmount[]) => (
    <><dt>{label}</dt><dd>{entries.length ? entries.map((entry) => <span key={entry.itemId}>{text(entry)}</span>) : t('map.laneEmpty')}</dd></>
  );
  return (
    <div className="map-place" role="status" aria-label={t('map.placeCard')}>
      <p><strong>{item(place.prototypeId)}</strong>{place.kind === 'machine' && place.recipeId && ` · ${recipe(place.recipeId)}`}{place.kind === 'station' && place.name && ` · ${place.name}`}</p>
      <dl>
        {place.kind === 'belt' && [t('map.laneRight'), t('map.laneLeft')].map((label, lane) => (
          <div key={label}>
            {list(t('map.laneOf', { lane: label, limit: rate(place.laneLimit) }), place.lanes[lane]!)}
          </div>
        ))}
        {place.kind === 'machine' && <>
          <div><dt>{t('map.work')}</dt><dd><span>{t(machineKeys[place.state])}{place.takes.length + place.gives.length > 0 && ` · ${percent(place.work)}`}</span></dd></div>
          {([['map.takes', place.takes], ['map.gives', place.gives]] as const).map(([key, entries]) => entries.length > 0 && (
            <div key={key}><dt>{t(key)}</dt><dd>{entries.map(({ itemId, ratePerSecond, fullRate }) => (
              <span key={itemId}>{t('map.ofFull', { item: item(itemId), rate: rate(ratePerSecond), full: rate(fullRate), unit: unit(itemId) })}</span>
            ))}</dd></div>
          ))}
        </>}
        {place.kind === 'station' && <>
          {place.unloads.length > 0 && <div>{list(t('map.unloads'), place.unloads)}</div>}
          {place.loads.length > 0 && <div>{list(t('map.loads'), place.loads)}</div>}
          {!place.unloads.length && !place.loads.length && <div><dt>{t('map.stationIdle')}</dt></div>}
        </>}
        {place.kind === 'store' && <>
          <div>{list(t('map.passes'), place.passes)}</div>
          {place.keeps.length > 0 && <div><dt>{t('map.keeps')}</dt><dd>{place.keeps.slice(0, 6).map((id) => <span key={id}>{item(id)}</span>)}</dd></div>}
        </>}
        {place.kind === 'pipes' && <div>{list(t('map.passes'), place.passes)}</div>}
      </dl>
      {!place.isCertain && <p className="warning-text">{t('map.uncertain')}</p>}
    </div>
  );
}

function InputRow({ group, amounts, onShow, onAnswer }: {
  group: readonly BaseInput[];
  amounts: Amounts;
  onShow: (input: BaseInput) => void;
  onAnswer: (ids: readonly string[], answer: BaseAnswer | undefined) => void;
}) {
  const { t, item } = useI18n();
  const [isOpen, setOpen] = useState(false);
  const first = group[0]!;
  const { kind, status, options } = first;
  const isAsked = status === 'ask';
  /** A pipe nobody is known to draw from: what it holds is known, how much flows is not. */
  const isStill = kind === 'fluid' && group.every(({ amounts: own }) => own.every(({ ratePerSecond }) => !ratePerSecond));
  const flows = isStill ? [] : mergeLanes(group.map(({ amounts: own }) => own));
  const ids = group.map(({ id }) => id);
  /** The rate given before: what the machines draw of it (`ratePerSecond`) can be less. */
  const givenRate = group.every(({ isRateKnown }) => isRateKnown)
    ? group.flatMap(({ amounts: own }) => own).reduce((sum, { limit }) => sum + (limit ?? 0), 0) : 0;
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const items = ['first', 'second'].map((name) => String(form.get(name) ?? '')).filter(Boolean);
    const text = String(form.get('rate') ?? '').trim();
    const rate = Number(text.replace(',', '.'));
    if (text && !(rate > 0 && Number.isFinite(rate))) {
      const field = event.currentTarget.elements.namedItem('rate') as HTMLInputElement;
      field.setCustomValidity(t('targets.rateInvalid'));
      field.reportValidity();
      return;
    }
    if (!items.length) return;
    onAnswer(ids, { items: [...new Set(items)], ...(text && { ratePerSecond: rate / group.length }) });
    setOpen(false);
  };
  const choice = (name: string, label: string, value: string) => (
    <label className="field-row"><span>{label}</span>
      <select name={name} defaultValue={value}>
        <option value="">{t('map.inputNone')}</option>
        {options.length > 0 && <optgroup label={t('map.inputFits')}>{options.map((id) => <option key={id} value={id}>{item(id)}</option>)}</optgroup>}
        <optgroup label={t('map.inputOther')}>{amounts.items.filter(({ id }) => !options.includes(id)).map(({ id, name: title }) => <option key={id} value={id}>{title}</option>)}</optgroup>
      </select>
    </label>
  );
  return (
    <li>
      <div className="map-input-head">
        <button type="button" className="link-button" title={t('map.showOnMap')} onClick={() => onShow(first)}>
          {t(inputKeys[kind])}{group.length > 1 && ` × ${group.length}`}
        </button>
        <span>{isAsked ? options.length <= 3 ? `${options.map(item).join(' / ')}?` : t('map.inputUnknown') : flows.length ? flows.map(amounts.text).join(' · ') : first.itemIds.map(item).join(' · ')}</span>
        {kind !== 'fluid' && kind !== 'robots' && <button type="button" className="link-button" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>{t(isAsked ? 'map.inputAnswer' : 'map.inputChange')}</button>}
      </div>
      {isOpen && <form className="map-input-form" onSubmit={save}>
        {choice('first', t(kind === 'belt' ? 'map.inputRight' : 'map.inputItem'), first.itemIds[0] ?? '')}
        {choice('second', t(kind === 'belt' ? 'map.inputLeft' : 'map.inputItemMore'), first.itemIds[1] ?? '')}
        <label className="field-row"><span>{t('map.inputRate')}</span><input name="rate" type="text" inputMode="decimal" placeholder={t('map.inputRateFull')}
          defaultValue={givenRate > 0 ? Math.round(givenRate * 1000) / 1000 : ''} onChange={(event) => event.currentTarget.setCustomValidity('')} /></label>
        <div className="map-actions">
          <button type="submit" className="secondary">{t('map.inputSave')}</button>
          {status === 'answered' && <button type="button" className="secondary" onClick={() => {
            onAnswer(ids, undefined);
            setOpen(false);
          }}>{t('map.inputForget')}</button>}
        </div>
      </form>}
    </li>
  );
}

function Totals({ reading, amounts: { rate } }: { reading: BaseReading; amounts: Amounts }) {
  const { t, item } = useI18n();
  const rows = reading.totals.filter(({ made, used }) => made > 0 || used > 0);
  return (
    <Fold className="map-totals" name={t('map.totals')}>
      {rows.length > 0 && <table>
        <thead><tr><th scope="col">{t('map.totalItem')}</th><th scope="col">{t('map.totalMade')}</th><th scope="col">{t('map.totalUsed')}</th></tr></thead>
        <tbody>{rows.map(({ itemId, made, used }) => <tr key={itemId}><th scope="row">{item(itemId)}</th><td>{rate(made)}</td><td>{rate(used)}</td></tr>)}</tbody>
      </table>}
      <p className="small muted">{t('map.readingNote')}</p>
      {!reading.isSettled && <p className="small muted">{t('map.readingRough')}</p>}
    </Fold>
  );
}
