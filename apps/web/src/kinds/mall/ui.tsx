import { mallMakeable, mallRefusals, planMall, robotMallOutline, robotMallRefusals, usualRequestSeconds, usualRowLength } from '@fbs/engine';
import type { MallItem, MallMaker, MallRefusal } from '@fbs/engine';
import type { BeltTier } from '@fbs/ir';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { GameDataProvider } from '../../catalog/GameDataContext';
import { automaticMachinesOf, baseGameData, researchedBeltTiersOf } from '../../catalog/gameData';
import type { GameData, GameDataId } from '../../catalog/gameData';
import { searchItems } from '../../catalog/itemSearch';
import { Fold } from '../../components/Fold';
import { GameDataSwitch } from '../../components/GameDataSwitch';
import { GameIcon } from '../../components/GameIcon';
import { Icon } from '../../components/Icon';
import { ResearchLevel } from '../../components/ResearchLevel';
import { useGameAssets } from '../../graphics/GameAssets';
import { kindMessages } from '../../i18n/locale';
import { useI18n } from '../../i18n/I18nProvider';
import { itemName } from '../../i18n/translate';
import type { FactoryKindUi, KindFormProps } from '../contract';
import { IdSelect, KindMoreSettings, NumberField } from '../fields';
import { useKindGameData } from '../useKindGameData';
import { useKindText } from '../useKindText';
import { defaultStacks, mallCandidates, mallPrototypeFields, mallPrototypes, openPresets, presetItems } from './choices';
import type { MallGroup, MallPrototypeField } from './choices';
import { automaticChoice, engineRequest, mallKind, mallLimits, mallListEmpty, mostStacks as mostStacksOf, ownChest, robotRequest } from './engine';
import type { MallRequest } from './engine';
import english from '../../i18n/locales/en/mall';

const messages = kindMessages('mall', english);
const englishName = (id: string) => itemName('en', id);
const assemblerRole = 'assembler';
/** More matches than this are not a search any more. */
const mostMatches = 40;

interface Choices {
  groups: readonly MallGroup[];
  prototypes: Record<MallPrototypeField, string[]>;
  machines: readonly string[];
}

const choicesCache = new WeakMap<GameData, Choices>();
function choicesOf(game: GameData): Choices {
  let found = choicesCache.get(game);
  if (!found) {
    found = {
      groups: mallCandidates(game.catalog, game.items), prototypes: mallPrototypes(game.catalog),
      machines: game.machineGroups.find(({ role }) => role === assemblerRole)?.machines ?? []
    };
    choicesCache.set(game, found);
  }
  return found;
}

/** The request without the field if `next` is nothing: so the link has no empty keys. */
function withField<K extends keyof MallRequest>(request: MallRequest, key: K, next: MallRequest[K] | undefined): MallRequest {
  const { [key]: _old, ...rest } = request;
  return (next === undefined ? rest : { ...rest, [key]: next }) as MallRequest;
}

/** Another data set: what it knows of the list stays. */
function changeGame(request: MallRequest, next: GameDataId): MallRequest {
  const { gameData: _old, ...rest } = request;
  if (next === 'space-age') return { ...rest, gameData: next };
  const { catalog, beltTiers } = baseGameData;
  const isKnown = (itemId: string) => catalog.getRecipesProducing(itemId).length > 0;
  const isEntity = (id: string | undefined) => id !== undefined && baseGameData.isKnownId(id);
  const { sciencePacks, machineId, inserterId, chestId, poleId, bring, ...own } = rest;
  return {
    ...own, items: own.items.filter(({ itemId }) => isKnown(itemId)), make: own.make.filter(({ itemId }) => isKnown(itemId)),
    beltTier: beltTiers.includes(own.beltTier) ? own.beltTier : beltTiers.at(-1)!,
    ...(bring && { bring: bring.filter(isKnown) }), ...(sciencePacks && { sciencePacks: sciencePacks.filter((id) => baseGameData.sciencePacks.includes(id)) }),
    ...(isEntity(machineId) && { machineId }), ...(isEntity(inserterId) && { inserterId }), ...(isEntity(chestId) && { chestId }), ...(isEntity(poleId) && { poleId })
  } as MallRequest;
}

interface Outline {
  refused: readonly MallRefusal[];
  /** Materials by where they come from; `next` are buildings that a neighbouring machine makes for others. */
  brought: readonly string[];
  made: readonly string[];
  next: readonly string[];
}

const nothing: Outline = { refused: [], brought: [], made: [], next: [] };

/** What the engine will make of the request on screen, before anything is drawn. */
function outlineOf(request: MallRequest, { catalog }: GameData): Outline {
  try {
    if (request.delivery === 'robots') return robotMallOutline(robotRequest(request, catalog), catalog);
    const { refused, brought, made, trunks } = planMall(engineRequest(request, catalog), catalog);
    const next = [...new Set(trunks.flatMap(({ cells }) => cells.flatMap(({ parts }) => parts.map(({ itemId }) => itemId))))];
    return { refused, brought, made: made.map(({ itemId }) => itemId), next };
  } catch {
    return nothing;
  }
}

const sameItems = (a: readonly MallItem[], b: readonly MallItem[]) =>
  a.length === b.length && a.every(({ itemId, stacks }, index) => itemId === b[index]!.itemId && stacks === b[index]!.stacks);

type Text = ReturnType<typeof useKindText>;

/** After the page is drawn: the element under the focus may be gone or disabled, and the focus must not fall to the top of the page. */
const focusSoon = (find: () => HTMLElement | null | undefined) => requestAnimationFrame(() => find()?.focus());
const listHeading = () => document.querySelector<HTMLElement>('.mall-list > summary');

/** The chosen items in the order in which they get their materials, each with its limit and what keeps it out. */
function ChosenList({ items, refused, most, game, kt, onChange }: {
  items: readonly MallItem[]; refused: readonly MallRefusal[]; most: number; game: GameData; kt: Text; onChange: (items: readonly MallItem[]) => void;
}) {
  const { item, number } = useI18n();
  const { graphics } = useGameAssets();
  const list = useRef<HTMLUListElement>(null);
  const names = (ids: readonly string[]) => ids.map(item).join(', ');
  const move = (from: number, to: number) => {
    const next = [...items];
    next.splice(to, 0, ...next.splice(from, 1));
    onChange(next);
    focusSoon(() => {
      const buttons = list.current?.children[to]?.querySelectorAll<HTMLButtonElement>('.mall-buttons button');
      const [same, other] = to < from ? [buttons?.[0], buttons?.[1]] : [buttons?.[1], buttons?.[0]];
      return same?.disabled ? other : same;
    });
  };
  const remove = (index: number) => {
    onChange(items.filter((_, at) => at !== index));
    // The focus goes to the same button of the next row.
    focusSoon(() => {
      const buttons = list.current?.querySelectorAll<HTMLButtonElement>('.mall-remove');
      return buttons?.[Math.min(index, buttons.length - 1)] ?? listHeading();
    });
  };
  return (
    <ul className="mall-chosen" ref={list} aria-label={kt('form.list')}>
      {items.map(({ itemId, stacks }, index) => {
        const refusal = refused.find((entry) => entry.itemId === itemId);
        const size = game.catalog.getStackSize(itemId);
        const name = item(itemId);
        return (
          <li key={itemId} className={refusal ? 'is-refused' : undefined}>
            <GameIcon graphics={graphics} id={itemId} size={24} />
            <span className="mall-name">{name}{size !== undefined && <small className="muted">{kt('form.count', { count: number(stacks * size) })}</small>}</span>
            <NumberField label={kt('form.stacks', { item: name })} hideLabel value={stacks} integer min={1} max={most} invalidText={kt('form.invalid')}
              onChange={(next) => onChange(items.map((entry, at) => (at === index ? { itemId, stacks: next } : entry)))} />
            <span className="mall-buttons">
              <button type="button" className="icon-button" aria-label={kt('form.up', { item: name })} disabled={index === 0} onClick={() => move(index, index - 1)}><Icon name="up" /></button>
              <button type="button" className="icon-button" aria-label={kt('form.down', { item: name })} disabled={index === items.length - 1} onClick={() => move(index, index + 1)}><Icon name="down" /></button>
              <button type="button" className="icon-button mall-remove" aria-label={kt('form.remove', { item: name })} onClick={() => remove(index)}><Icon name="close" /></button>
            </span>
            {refusal && <small className="warning-text">{kt(`reason.${refusal.code}`, { items: names(refusal.items) })}</small>}
          </li>
        );
      })}
    </ul>
  );
}

/** Every item of the data set as a switch with its icon: by group, or what the search finds. */
function ItemSwitches({ groups, chosen, closed, game, kt, onToggle, onGroup }: {
  groups: readonly MallGroup[]; chosen: ReadonlySet<string>; closed: ReadonlyMap<string, MallRefusal>; game: GameData; kt: Text;
  onToggle: (itemId: string) => void; onGroup: (items: readonly string[], on: boolean) => void;
}) {
  const { item, number } = useI18n();
  const { graphics } = useGameAssets();
  const [query, setQuery] = useState('');
  const all = useMemo(() => groups.flatMap(({ items }) => items).map((id) => ({ id, isFluid: false })), [groups]);
  const matches = query.trim() ? searchItems(all, query, item, englishName).slice(0, mostMatches) : undefined;
  const switches = (ids: readonly string[], named: boolean) => (
    <div className={named || !graphics ? 'mall-switches is-named' : 'mall-switches'}>
      {ids.map((itemId) => {
        const refusal = closed.get(itemId);
        const name = item(itemId);
        const reason = refusal && kt(`reason.${refusal.code}`, { items: refusal.items.map(item).join(', ') });
        return (
          <label key={itemId} className={refusal ? 'is-closed' : undefined} title={reason ? `${name}. ${reason}` : name}>
            <input type="checkbox" checked={chosen.has(itemId)} aria-label={name} onChange={() => onToggle(itemId)} />
            <GameIcon graphics={graphics} id={itemId} size={28} />
            {(named || !graphics) && <span>{name}{reason && <small>{reason}</small>}</span>}
          </label>
        );
      })}
    </div>
  );
  return (
    <div className="mall-groups" role="group" aria-label={kt('form.add')}>
      <input type="text" role="searchbox" value={query} placeholder={kt('form.search')} aria-label={kt('form.search')} autoComplete="off" spellCheck={false}
        onChange={(event) => setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          // Enter would generate the mall instead of adding the item that was found.
          if (event.key !== 'Enter') return;
          event.preventDefault();
          if (matches?.[0] && !chosen.has(matches[0].id)) onToggle(matches[0].id);
        }} />
      {matches && (matches.length ? switches(matches.map(({ id }) => id), true) : <p className="small muted" role="status">{kt('form.noMatches')}</p>)}
      <div hidden={matches !== undefined}>
        {groups.filter(({ items }) => items.length).map(({ id, items }) => {
          const count = items.filter((itemId) => chosen.has(itemId)).length;
          const open = items.filter((itemId) => !closed.has(itemId));
          return (
            <Fold key={`${game.id}-${id}`} name={kt(`group.${id}`)} value={kt('form.chosen', { count: number(count), total: number(items.length) })}>
              {switches(items, false)}
              {id !== 'other' && <div className="mall-group-actions">
                <button type="button" className="link-button" disabled={open.every((itemId) => chosen.has(itemId))} onClick={() => onGroup(open, true)}>{kt('form.all')}</button>
                <button type="button" className="link-button" disabled={!count} onClick={() => onGroup(items, false)}>{kt('form.none')}</button>
              </div>}
            </Fold>
          );
        })}
      </div>
    </div>
  );
}

/** Where each material comes from: a switch for those the mall can make itself. */
function Materials({ outline, makeable, make, bring, robots, kt, onSource }: {
  outline: Outline; makeable: ReadonlySet<string>; make: readonly MallMaker[]; bring: readonly string[]; robots: boolean; kt: Text;
  /** `make` leaves the number of machines to the engine. */
  onSource: (itemId: string, source: 'bring' | 'make' | number) => void;
}) {
  const { item, number } = useI18n();
  const { graphics } = useGameAssets();
  const { brought, made, next } = outline;
  const ids = [...new Set([...made, ...next, ...brought.filter((id) => makeable.has(id)), ...brought])];
  return (
    <ul className="mall-materials" aria-label={kt('form.materials')}>
      {ids.map((itemId) => {
        const isMade = made.includes(itemId) || next.includes(itemId);
        const maker = make.find((entry) => entry.itemId === itemId);
        const name = item(itemId);
        return (
          <li key={itemId}>
            <GameIcon graphics={graphics} id={itemId} size={24} />
            <span className="mall-name">{name}{next.includes(itemId) && !robots && <small className="muted">{kt('form.nextDoor')}</small>}</span>
            {isMade || makeable.has(itemId) || bring.includes(itemId) ? (
              <select aria-label={kt('form.source', { item: name })} value={isMade ? String(maker?.machines ?? 'make') : 'bring'}
                onChange={({ currentTarget: { value } }) => onSource(itemId, value === 'bring' || value === 'make' ? value : Number(value))}>
                <option value="bring">{kt('form.bring')}</option>
                <option value="make">{kt('form.make')}</option>
                {made.includes(itemId) && Array.from({ length: mallLimits.makers }, (_, at) => (
                  <option key={at} value={at + 1}>{kt('form.makeWith', { count: number(at + 1) })}</option>
                ))}
              </select>
            ) : <span className="muted">{kt('form.bring')}</span>}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * From top to bottom: what the player has (data set, research), what to build (lists by stage, the chosen items in order, every
 * other item by search or group), where the materials come from, and what the mall is built of.
 */
function MallForm({ value, onChange, advanced }: KindFormProps<MallRequest>) {
  const { t, item, entity, number } = useI18n();
  const kt = useKindText(messages);
  const gameId = value.gameData ?? 'base';
  const { game: loaded, load } = useKindGameData(gameId);
  const game = loaded ?? baseGameData;
  const { catalog } = game;
  const { sciencePacks, items, make } = value;
  const robots = value.delivery === 'robots';
  const { groups, prototypes, machines } = choicesOf(game);
  const automatic = { ...automaticChoice(value, catalog), machineId: automaticMachinesOf(game, sciencePacks)[assemblerRole]! };
  /** What the last press of a list, "clear" or a group replaced. */
  const [before, setBefore] = useState<MallRequest>();

  // The outline of a long list takes a moment: typing goes first.
  const late = useDeferredValue(value);
  const outline = useMemo(() => (loaded ? outlineOf(late, loaded) : nothing), [late, loaded]);
  const machineId = value.machineId ?? automatic.machineId;
  const rules = useMemo(() => ({ machineId, ...(sciencePacks && { sciencePacks }) }), [machineId, sciencePacks]);
  /** What the mall could not make even alone. The refusal is shown, and the item can be chosen all the same: research may come. */
  const closed = useMemo(() => {
    if (!loaded) return new Map<string, MallRefusal>();
    const ids = choicesOf(loaded).groups.flatMap(({ items: own }) => own);
    const found = robots ? robotMallRefusals(ids, rules, loaded.catalog) : mallRefusals(ids, rules, loaded.catalog, []);
    return new Map(found.map((refusal) => [refusal.itemId, refusal]));
  }, [rules, loaded, robots]);
  const makeable = useMemo(() => new Set(loaded ? mallMakeable(outline.brought, rules, loaded.catalog) : []), [outline, rules, loaded]);

  // The other data set has loaded: what it cannot make goes, or a link would not open.
  useEffect(() => {
    if (!loaded) return;
    const isMade = ({ itemId }: { itemId: string }) => loaded.catalog.getRecipesProducing(itemId).length > 0;
    const bring = value.bring?.filter((itemId) => isMade({ itemId }));
    if (value.items.every(isMade) && value.make.every(isMade) && bring?.length === value.bring?.length) return;
    onChange(withField({ ...value, items: value.items.filter(isMade), make: value.make.filter(isMade) }, 'bring', bring?.length ? bring : undefined));
  }, [loaded, value, onChange]);

  const chosen = new Set(items.map(({ itemId }) => itemId));
  const tiers = researchedBeltTiersOf(game, sciencePacks);
  const beltTiers = game.beltTiers.filter((tier) => tiers.includes(tier) || tier === value.beltTier);
  const chestId = ownChest(value, catalog);
  const mostStacks = mostStacksOf(value, catalog);
  const set = (patch: Partial<MallRequest>) => {
    setBefore(undefined);
    onChange({ ...value, ...patch });
  };
  const setField = <K extends keyof MallRequest>(key: K, next: MallRequest[K] | undefined) => {
    setBefore(undefined);
    onChange(withField(value, key, next));
  };
  /** A change of the whole list, which one press takes back. */
  const replace = (next: readonly MallItem[]) => {
    setBefore(value);
    onChange({ ...value, items: next.slice(0, mallLimits.items) });
  };
  const withItems = (ids: readonly string[]) => [...items, ...ids.filter((id) => !chosen.has(id)).map((itemId) => ({ itemId, stacks: Math.min(mostStacks, defaultStacks(itemId)) }))];
  const everything = () => groups.filter(({ id }) => id !== 'other').flatMap(({ items: own }) => own).filter((id) => !closed.has(id));
  const isBuilding = (itemId: string) => [...(catalog.listEntities?.() ?? []), ...(catalog.listRailways?.() ?? [])].some(({ id }) => id === itemId);
  const setSource = (itemId: string, source: 'bring' | 'make' | number) => {
    const makers = make.filter((entry) => entry.itemId !== itemId);
    const brought = (value.bring ?? []).filter((id) => id !== itemId);
    const wasBrought = brought.length !== (value.bring ?? []).length;
    // What a neighbouring machine would make has to be named to come ready; taken off that list, the neighbour makes it again.
    const isPart = chosen.has(itemId) || outline.next.includes(itemId) || isBuilding(itemId);
    const nextMake = source === 'bring' || (source === 'make' && wasBrought && isPart) ? makers : [...makers, { itemId, ...(source !== 'make' && { machines: source }) }];
    const nextBring = source === 'bring' && isPart ? [...brought, itemId] : brought;
    setBefore(undefined);
    onChange(withField({ ...value, make: nextMake }, 'bring', nextBring.length ? nextBring : undefined));
  };
  const prototypeFields = mallPrototypeFields.filter((field) => field !== 'chestId' || !(robots && value.keepStock));
  const ownOf = (field: MallPrototypeField) => (field === 'chestId' ? chestId : value[field]);
  const isProvider = (id: string) => catalog.getEntity(id).container?.logisticMode !== undefined;

  return (
    <GameDataProvider value={{ game }}><fieldset className="kind-form">
      <legend className="visually-hidden">{kt('title')}</legend>
      <GameDataSwitch value={gameId} {...(load && { load })} onChange={(next) => { if (next !== gameId) { setBefore(undefined); onChange(changeGame(value, next)); } }} />
      <ResearchLevel packs={sciencePacks} onChange={(packs) => setField('sciencePacks', packs)} />
      <div className="field-row"><span id="mall-delivery">{kt('form.delivery')}</span>
        <div className="mode-switch" role="radiogroup" aria-labelledby="mall-delivery">
          {([undefined, 'robots'] as const).map((option) => (
            <label key={option ?? 'belts'}>
              <input type="radio" name="mall-delivery" checked={option === value.delivery} onChange={() => setField('delivery', option)} />
              {kt(`form.delivery.${option ?? 'belts'}`)}
            </label>
          ))}
        </div>
      </div>

      <div className="button-choice" role="group" aria-label={kt('form.presets')}>
        {openPresets(sciencePacks).map((preset) => {
          const own = presetItems(preset);
          return (
            <button key={preset.id} type="button" className="secondary" aria-pressed={sameItems(own, items)} onClick={() => replace(own)}>{kt(`preset.${preset.id}`)}</button>
          );
        })}
        <button type="button" className="secondary" onClick={() => replace(everything().map((itemId) => ({ itemId, stacks: defaultStacks(itemId) })))}>{kt('preset.everything')}</button>
      </div>

      <Fold strong name={kt('form.list')} value={kt('form.items', { count: number(items.length) })} open onToggle={undefined} className="mall-list">
        <ChosenList items={items} refused={outline.refused} most={mostStacks} game={game} kt={kt} onChange={(next) => set({ items: next })} />
        {!items.length && <p className="small warning-text" role="status">{kt(`issue.${mallListEmpty}`)}</p>}
        <div className="mall-group-actions">
          <button type="button" className="link-button" disabled={!items.length} onClick={() => replace([])}>{kt('form.clear')}</button>
          {before && <button type="button" className="link-button" onClick={() => { onChange(before); setBefore(undefined); focusSoon(listHeading); }}>{kt('form.undo')}</button>}
        </div>
        {items.length > 0 && <p className="small muted">{kt('form.stacksHint')}</p>}
        {outline.refused.length > 0 && <p className="small warning-text" role="status">{kt('form.refused', { items: outline.refused.map(({ itemId }) => item(itemId)).join(', ') })}</p>}
        {outline.refused.some(({ code }) => code === 'MALL_ITEM_TRUNKS') && (
          <button type="button" className="link-button" onClick={() => setField('trunks', undefined)}>{kt('form.moreTrunks')}</button>
        )}
      </Fold>

      <Fold strong name={kt('form.add')}>
        <ItemSwitches groups={groups} chosen={chosen} closed={closed} game={game} kt={kt}
          onToggle={(itemId) => { if (chosen.has(itemId)) set({ items: items.filter((entry) => entry.itemId !== itemId) }); else if (items.length < mallLimits.items) set({ items: withItems([itemId]) }); }}
          onGroup={(ids, on) => replace(on ? withItems(ids) : items.filter(({ itemId }) => !ids.includes(itemId)))} />
      </Fold>

      <Fold strong name={kt('form.materials')} value={kt('form.sources', { bring: number(outline.brought.length), make: number(outline.made.length) })}>
        <Materials outline={outline} makeable={makeable} make={make} bring={value.bring ?? []} robots={robots} kt={kt} onSource={setSource} />
        <p className="small muted">{kt(robots ? 'form.materialsRobots' : 'form.materialsHint')}</p>
      </Fold>

      {!robots && (
        <label className="field-row"><span>{t('options.belt')}</span>
          <select value={value.beltTier} onChange={(event) => set({ beltTier: event.currentTarget.value as BeltTier })}>
            {beltTiers.map((tier) => (
              <option key={tier} value={tier}>{t('options.beltOption', { name: t(`belt.${tier}`), rate: number(catalog.getBeltThroughput(tier)) })}</option>
            ))}
          </select>
        </label>
      )}
      <IdSelect label={kt('form.machine')} value={value.machineId} choices={machines} automatic={kt('form.automatic', { entity: entity(automatic.machineId) })}
        onChange={(id) => setField('machineId', id)} />
      {robots && (<>
        <label className="check-option"><input type="checkbox" checked={value.roboports ?? false} onChange={(event) => setField('roboports', event.currentTarget.checked || undefined)} />
          <span>{kt('form.roboports')}</span><small>{kt('form.roboportsHint')}</small></label>
        <label className="check-option"><input type="checkbox" checked={value.keepStock ?? false} onChange={(event) => setField('keepStock', event.currentTarget.checked || undefined)} />
          <span>{kt('form.keepStock')}</span><small>{kt('form.keepStockHint')}</small></label>
      </>)}
      <KindMoreSettings advanced={advanced} chosen={[
        value.rowLength !== undefined && kt('form.rowValue', { count: number(value.rowLength) }),
        robots && value.requestSeconds !== undefined && kt('form.requestValue', { count: number(value.requestSeconds) }),
        ...prototypeFields.map((field) => ownOf(field)).map((id) => id && entity(id))
      ]}>
        {advanced && <>
          <NumberField label={kt('form.rowLength')} value={value.rowLength ?? usualRowLength} integer min={1} max={mallLimits.rowLength} invalidText={kt('form.invalid')}
            onChange={(next) => { if (next !== (value.rowLength ?? usualRowLength)) setField('rowLength', next); }} />
          {robots && <NumberField label={kt('form.requestSeconds')} value={value.requestSeconds ?? usualRequestSeconds} integer min={1} max={mallLimits.requestSeconds}
            invalidText={kt('form.invalid')} onChange={(next) => { if (next !== (value.requestSeconds ?? usualRequestSeconds)) setField('requestSeconds', next); }} />}
          {prototypeFields.map((field) => (
            <IdSelect key={field} label={kt(`form.${field}`)} value={ownOf(field)} choices={prototypes[field].filter((id) => !(robots && field === 'chestId') || isProvider(id))}
              automatic={field === 'poleId' || (robots && field === 'chestId') ? kt('form.automaticChoice') : kt('form.automatic', { entity: entity(automatic[field]) })}
              onChange={(id) => setField(field, id)} />
          ))}
        </>}
      </KindMoreSettings>
    </fieldset></GameDataProvider>
  );
}

export const mallUi: FactoryKindUi<MallRequest> = { id: mallKind.id, Form: MallForm, messages, changeGameData: changeGame };
