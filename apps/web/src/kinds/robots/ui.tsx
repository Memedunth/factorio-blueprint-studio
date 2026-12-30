import { useEffect, useMemo, useState } from 'react';
import { chestArms, getEntityFootprint } from '@fbs/engine';
import type { EntityPrototype, SurfacePrototype } from '@fbs/ir';
import { GameDataProvider } from '../../catalog/GameDataContext';
import type { GameDataContextValue } from '../../catalog/GameDataContext';
import { baseGameData, surfaceProducible } from '../../catalog/gameData';
import type { GameData } from '../../catalog/gameData';
import { defaultSurfaceId, surfaceIds } from '../../catalog/gameDataId';
import type { GameDataId } from '../../catalog/gameDataId';
import { machineGroupsFor } from '../../catalog/surfaceMachines';
import { GameDataSwitch } from '../../components/GameDataSwitch';
import { Icon } from '../../components/Icon';
import { ItemPicker } from '../../components/ItemPicker';
import { ResearchLevel } from '../../components/ResearchLevel';
import { TargetsForm } from '../../components/TargetsForm';
import { newRow, rowRatePerSecond } from '../../form/factoryForm';
import type { TargetRow } from '../../form/factoryForm';
import type { MessageKey } from '../../i18n/en';
import { useI18n } from '../../i18n/I18nProvider';
import { humanizeId, interpolate } from '../../i18n/translate';
import type { MessageParams } from '../../i18n/translate';
import type { FactoryKindUi, KindFormProps } from '../contract';
import { KindMoreSettings } from '../fields';
import { useKindGameData } from '../useKindGameData';
import { robotPrototypeFields, robotsKind } from './engine';
import type { RobotPrototypeField, RobotsRequest, RobotsTarget } from './engine';

const en = {
  title: 'Robot factory',
  'form.supplied.legend': 'Items brought from outside',
  'form.supplied.hint': 'They arrive in the chests on the west edge. Without any, only raw resources of the map come from outside.',
  'form.supplied.item': 'Item',
  'form.supplied.add': 'Add an item',
  'form.supplied.remove': 'Remove {item}',
  'form.machines.legend': 'Machines',
  'form.prototypes.legend': 'Logistic network',
  'form.prototypes.auto': 'Automatic',
  'form.robotId': 'Robot',
  'form.roboportId': 'Roboport',
  'form.requesterId': 'Requester chest',
  'form.providerId': 'Provider chest',
  'form.inserterId': 'Inserter',
  'form.poleId': 'Electric pole',
  'fact.size': 'Size, tiles',
  'fact.entities': 'Entities: {value}',
  'fact.copies': 'Factories like this one for the whole request: {value}',
  'fact.each': 'Each of them makes {item}: {rate}/s',
  'fact.roboports': 'Roboports: {value}',
  'fact.robots': 'Robots to put into the roboports: {value}',
  'fact.powerMW': 'Peak power: {value} MW',
  'fact.intakeChests': 'Intake chests on the west edge: {value}',
  'fact.intake': 'Put {rate}/s of {item} into the intake chests',
  'fact.pipeIn': 'Pipe {rate}/s of {item} to the west edge, row {row}',
  'fact.pipeOut': 'Take {rate}/s of {item} away by pipe from the west edge, row {row}',
  'issue.ROBOT_FACTORY': 'The robot factory check failed.',
  'issue.ROBOTS_ARM_SHORTFALL': 'An inserter cannot keep its machine going.',
  'issue.ROBOTS_BEACONS_UNSUPPORTED': 'The plan needs beacons, which a robot factory does not place.',
  'issue.ROBOTS_CHARGING_SHORTFALL': 'The roboports cannot charge the whole fleet.',
  'issue.ROBOTS_CHEST_UNSUITABLE': 'The chosen chest is not a one-tile logistic chest of the right kind.',
  'issue.ROBOTS_COVERAGE': 'A chest lies outside every roboport\'s logistic area.',
  'issue.ROBOTS_EMPTY_PLAN': 'The plan has no machines or no product.',
  'issue.ROBOTS_FINAL_CONSUMED': 'A product is also an ingredient of the factory: the outtake would starve the machines.',
  'issue.ROBOTS_FLEET': 'Put the robots into the roboports yourself: the blueprint does not carry them.',
  'issue.ROBOTS_FLEET_SHORTFALL': 'Too few robots for the deliveries.',
  'issue.ROBOTS_FLUID_TARGET': 'The target is a fluid, and robots carry only items: choose the Production kind for it.',
  'issue.ROBOTS_FLUID_UNSUPPORTED': 'A machine of the plan has its pipes where the chests stand. Bring what it makes from outside.',
  'issue.ROBOTS_SMALLER': 'No layout was found for the whole request in one factory: too many roboports are needed beside the machines. This factory makes a part of it: place several, with their logistic networks apart.',
  'issue.ROBOTS_IMPORTS': 'This planet does not make some of the ingredients: bring them ready-made. They are among the items for the intake chests.',
  'issue.ROBOTS_PIPES': 'Robots carry no fluid: connect the pipes on the west edge. The rows are listed in “How to start”, counted from the top.',
  'issue.ROBOTS_INSERTER_UNSUITABLE': 'No suitable inserter moves the items fast enough.',
  'issue.ROBOTS_INTAKE': 'Feed the chests on the west edge with the listed items, one inserter from a belt each.',
  'issue.ROBOTS_INTAKE_MISSING': 'An item the factory needs has no intake chest.',
  'issue.ROBOTS_LAYOUT': 'The factory does not fit into the roboports\' logistic areas.',
  'issue.ROBOTS_MACHINE_UNFED': 'A machine has no inserter from a requester chest.',
  'issue.ROBOTS_MACHINE_UNPLANNED': 'A machine makes nothing the plan asks for.',
  'issue.ROBOTS_MACHINE_UNSUPPORTED': 'A machine of the plan cannot work between logistic chests.',
  'issue.ROBOTS_NETWORK': 'The roboports join any roboport nearby: other chests of that network change where robots fly.',
  'issue.ROBOTS_NETWORK_SPLIT': 'The roboports form more than one logistic network.',
  'issue.ROBOTS_OUTPUT_BLOCKED': 'A machine has no free way into a provider chest.',
  'issue.ROBOTS_PLAN_MISSING': 'The blueprint carries no production plan to check.',
  'issue.ROBOTS_POLE_UNSUITABLE': 'No suitable electric pole powers the factory.',
  'issue.ROBOTS_PRODUCTION_SHORTFALL': 'The machines make less than the plan asks for.',
  'issue.ROBOTS_PRODUCT_STRANDED': 'A product has no chest where robots can take it.',
  'issue.ROBOTS_REQUEST_MISSING': 'A requester chest does not request what its machine needs.',
  'issue.ROBOTS_ROBOPORT_UNSUITABLE': 'The chosen roboport has no logistic area or no chargers.',
  'issue.ROBOTS_ROBOT_UNSUITABLE': 'The chosen robot is not a logistic robot.',
  'issue.ROBOTS_SUPPLY_MISSING': 'An ingredient has no source in the logistic network.',
  'issue.ROBOTS_TARGET_INVALID': 'Every target needs an item and a positive rate.',
  'issue.ROBOTS_SURFACE_UNSUPPORTED': 'A robot factory cannot stand on this surface: its buildings freeze or robots drain faster there.',
  'issue.ROBOTS_SPOILAGE_UNSUPPORTED': 'An item of the plan spoils: it would rot in the logistic chests.',
  'issue.ROBOTS_LIGHTNING': 'Lightning strikes this surface every night: put the factory inside the range of lightning collectors or rods.',
  'issue.SURFACE_TARGET_UNREACHABLE': 'This surface cannot make the product: bring what it lacks from outside or choose another surface.',
  'issue.SURFACE_UNKNOWN': 'The game data has no such surface.',
  'issue.SUPPLIED_ITEM_UNKNOWN': 'An item brought from outside is unknown.',
  'issue.SUPPLIED_ITEM_IS_TARGET': 'An item cannot be both a target and brought from outside.',
  'issue.SUPPLIED_FLUID_UNSUPPORTED': 'Only items, not fluids, can be brought from outside.',
  'issue.SUPPLIED_MATERIAL_UNSUPPORTED': 'An item brought from outside must have normal quality.',
  'issue.SUPPLIED_ITEM_DUPLICATE': 'An item brought from outside is listed twice.',
  'issue.SUPPLIED_ITEM_UNUSED': 'The plan does not use an item brought from outside.',
  'issue.ENTITY_REQUIRES_RESEARCH': 'The blueprint uses a building your research level has not unlocked yet.'
} as const;

export type RobotsMessageKey = keyof typeof en;

const uk: Readonly<Record<RobotsMessageKey, string>> = {
  title: 'Завод на роботах',
  'form.supplied.legend': 'Предмети ззовні',
  'form.supplied.hint': 'Вони приходять у скрині західного краю. Без них ззовні йде лише сировина мапи.',
  'form.supplied.item': 'Предмет',
  'form.supplied.add': 'Додати предмет',
  'form.supplied.remove': 'Прибрати {item}',
  'form.machines.legend': 'Машини',
  'form.prototypes.legend': 'Логістична мережа',
  'form.prototypes.auto': 'Автоматично',
  'form.robotId': 'Робот',
  'form.roboportId': 'Робопорт',
  'form.requesterId': 'Скриня-запитувач',
  'form.providerId': 'Скриня-постачальник',
  'form.inserterId': 'Маніпулятор',
  'form.poleId': 'Опора ЛЕП',
  'fact.size': 'Розмір, тайлів',
  'fact.entities': 'Сутностей: {value}',
  'fact.copies': 'Таких заводів на весь запит: {value}',
  'fact.each': 'Кожен із них робить {item}: {rate}/с',
  'fact.roboports': 'Робопортів: {value}',
  'fact.robots': 'Роботів покласти в робопорти: {value}',
  'fact.powerMW': 'Пікова потужність: {value} МВт',
  'fact.intakeChests': 'Вхідних скринь на західному краї: {value}',
  'fact.intake': 'Подавати {rate}/с {item} у вхідні скрині',
  'fact.pipeIn': 'Підвести трубою {rate}/с {item} до західного краю, рядок {row}',
  'fact.pipeOut': 'Відвести трубою {rate}/с {item} із західного краю, рядок {row}',
  'issue.ROBOT_FACTORY': 'Перевірка заводу на роботах не пройшла.',
  'issue.ROBOTS_ARM_SHORTFALL': 'Маніпулятор не встигає за своєю машиною.',
  'issue.ROBOTS_BEACONS_UNSUPPORTED': 'План потребує маяків, а завод на роботах їх не ставить.',
  'issue.ROBOTS_CHARGING_SHORTFALL': 'Робопорти не встигають заряджати весь флот.',
  'issue.ROBOTS_CHEST_UNSUITABLE': 'Вибрана скриня — не однотайлова логістична скриня потрібного виду.',
  'issue.ROBOTS_COVERAGE': 'Скриня лежить поза логістичною зоною всіх робопортів.',
  'issue.ROBOTS_EMPTY_PLAN': 'У плані немає машин або продукту.',
  'issue.ROBOTS_FINAL_CONSUMED': 'Продукт заводу водночас його інгредієнт: вихідна скриня залишить машини без нього.',
  'issue.ROBOTS_FLEET': 'Покладіть роботів у робопорти самі: креслення їх не несе.',
  'issue.ROBOTS_FLEET_SHORTFALL': 'Роботів замало для доставок.',
  'issue.ROBOTS_FLUID_TARGET': 'Ціль — рідина, а роботи возять лише предмети: для неї виберіть вид «Виробництво».',
  'issue.ROBOTS_FLUID_UNSUPPORTED': 'Машина плану має труби там, де стоять скрині. Привозьте її продукт ззовні.',
  'issue.ROBOTS_SMALLER': 'Для всього запиту в одному заводі розкладки не знайшлося: біля машин треба забагато робопортів. Цей завод робить частину: поставте кілька таких заводів, щоб їхні логістичні мережі не торкалися.',
  'issue.ROBOTS_IMPORTS': 'Частину інгредієнтів ця планета не робить: привозьте їх готовими. Вони є серед предметів для вхідних скринь.',
  'issue.ROBOTS_PIPES': 'Рідин роботи не возять: під\'єднайте труби на західному краї. Рядки перелічено в «Як запустити», рахунок зверху.',
  'issue.ROBOTS_INSERTER_UNSUITABLE': 'Жоден придатний маніпулятор не встигає переносити предмети.',
  'issue.ROBOTS_INTAKE': 'Подавайте в скрині західного краю перелічені предмети, кожну одним маніпулятором зі стрічки.',
  'issue.ROBOTS_INTAKE_MISSING': 'Предмет, потрібний заводу, не має вхідної скрині.',
  'issue.ROBOTS_LAYOUT': 'Завод не вміщується в логістичні зони робопортів.',
  'issue.ROBOTS_MACHINE_UNFED': 'Машина не має маніпулятора зі скрині-запитувача.',
  'issue.ROBOTS_MACHINE_UNPLANNED': 'Машина робить те, чого план не просить.',
  'issue.ROBOTS_MACHINE_UNSUPPORTED': 'Машина плану не може працювати між логістичними скринями.',
  'issue.ROBOTS_NETWORK': 'Робопорти з\'єднуються з будь-яким робопортом поруч: інші скрині тієї мережі змінять, куди летять роботи.',
  'issue.ROBOTS_NETWORK_SPLIT': 'Робопорти утворюють більше однієї логістичної мережі.',
  'issue.ROBOTS_OUTPUT_BLOCKED': 'Машина не має вільного шляху в скриню-постачальник.',
  'issue.ROBOTS_PLAN_MISSING': 'Креслення не несе плану виробництва для перевірки.',
  'issue.ROBOTS_POLE_UNSUITABLE': 'Жодна придатна опора ЛЕП не живить завод.',
  'issue.ROBOTS_PRODUCTION_SHORTFALL': 'Машини роблять менше, ніж просить план.',
  'issue.ROBOTS_PRODUCT_STRANDED': 'Продукт не має скрині, звідки його заберуть роботи.',
  'issue.ROBOTS_REQUEST_MISSING': 'Скриня-запитувач не запитує того, що потрібно її машині.',
  'issue.ROBOTS_ROBOPORT_UNSUITABLE': 'Вибраний робопорт не має логістичної зони або зарядних місць.',
  'issue.ROBOTS_ROBOT_UNSUITABLE': 'Вибраний робот — не логістичний.',
  'issue.ROBOTS_SUPPLY_MISSING': 'Інгредієнт не має джерела в логістичній мережі.',
  'issue.ROBOTS_TARGET_INVALID': 'Кожна ціль потребує предмета й додатної швидкості.',
  'issue.ROBOTS_SURFACE_UNSUPPORTED': 'Завод на роботах не може стояти на цій поверхні: будівлі там замерзають або роботи витрачають більше енергії.',
  'issue.ROBOTS_SPOILAGE_UNSUPPORTED': 'Предмет плану псується: він зіпсується в логістичних скринях.',
  'issue.ROBOTS_LIGHTNING': 'Блискавки б\'ють на цій поверхні щоночі: ставте завод у радіусі колекторів блискавок чи громовідводів.',
  'issue.SURFACE_TARGET_UNREACHABLE': 'Ця поверхня не може зробити продукт: привезіть ззовні те, чого їй бракує, або виберіть іншу поверхню.',
  'issue.SURFACE_UNKNOWN': 'У даних гри немає такої поверхні.',
  'issue.SUPPLIED_ITEM_UNKNOWN': 'Предмет ззовні невідомий.',
  'issue.SUPPLIED_ITEM_IS_TARGET': 'Предмет не може бути водночас ціллю й привезеним ззовні.',
  'issue.SUPPLIED_FLUID_UNSUPPORTED': 'Ззовні можна привозити лише предмети, не рідини.',
  'issue.SUPPLIED_MATERIAL_UNSUPPORTED': 'Предмет ззовні має бути звичайної якості.',
  'issue.SUPPLIED_ITEM_DUPLICATE': 'Предмет ззовні вказано двічі.',
  'issue.SUPPLIED_ITEM_UNUSED': 'План не використовує предмет, привезений ззовні.',
  'issue.ENTITY_REQUIRES_RESEARCH': 'Креслення використовує будівлю, якої ваш рівень досліджень ще не відкрив.'
};

export const robotsMessages: { readonly en: Readonly<Record<RobotsMessageKey, string>>; readonly uk: Readonly<Record<RobotsMessageKey, string>> } = { en, uk };

/** Machine group labels are shared with the belt kind's form. */
const roleLabels: Readonly<Record<string, MessageKey>> = { furnace: 'options.furnace', assembler: 'options.assembler' };

const oneTile = (entity: EntityPrototype) => {
  const { width, height } = getEntityFootprint(entity, 'N');
  return width === 1 && height === 1;
};

/** Prototypes the engine accepts for each optional ID, in catalog order. Logistic modes are the catalog's mode names. */
function prototypeChoices({ catalog }: GameData): Record<RobotPrototypeField, string[]> {
  const entities = catalog.listEntities?.() ?? [];
  const chests = (mode: string) => entities.filter((entity) => entity.container?.logisticMode === mode && oneTile(entity)).map(({ id }) => id);
  return {
    robotId: (catalog.listRobots?.() ?? []).filter(({ kind }) => kind === 'logistic').map(({ id }) => id),
    roboportId: entities.filter(({ roboport, energySourceType }) => !!roboport && energySourceType === 'electric'
      && roboport.logisticsRadius > 0 && roboport.chargingStations > 0 && roboport.chargingKW > 0).map(({ id }) => id),
    requesterId: chests('requester'),
    providerId: chests('passive-provider'),
    inserterId: chestArms(catalog).map(({ id }) => id),
    poleId: entities.filter((entity) => entity.category === 'power-pole' && oneTile(entity)
      && (entity.powerSupplyRadius ?? 0) > 0 && (entity.wireReach ?? 0) > 0).map(({ id }) => id)
  };
}

const choicesCache = new WeakMap<GameData, Record<RobotPrototypeField, string[]>>();
function choicesOf(game: GameData): Record<RobotPrototypeField, string[]> {
  const known = choicesCache.get(game);
  if (known) return known;
  const created = prototypeChoices(game);
  choicesCache.set(game, created);
  return created;
}

/** Surfaces where a robot factory stands: planets where buildings do not freeze (see `ROBOTS_SURFACE_UNSUPPORTED`). */
const robotSurfaces = (surfaces: readonly SurfacePrototype[]) => surfaceIds.filter((id) =>
  surfaces.some((surface) => surface.id === id && surface.kind === 'planet' && !surface.requiresHeating));

/** Another data set: targets it knows stay; machines, prototypes and research level are each set's own. */
function changeGame(request: RobotsRequest, next: GameDataId): RobotsRequest {
  if (next === 'space-age') {
    return { targets: request.targets, ...(request.suppliedItems && { suppliedItems: request.suppliedItems }), gameData: next, surfaceId: defaultSurfaceId };
  }
  const targets = request.targets.filter(({ itemId }) => baseGameData.items.some(({ id }) => id === itemId));
  const supplied = request.suppliedItems?.filter((id) => baseGameData.isKnownId(id));
  return { targets: targets.length ? targets : robotsKind.defaultRequest(baseGameData.catalog).targets, ...(supplied?.length && { suppliedItems: supplied }) };
}

/** A number without the tail of binary rounding: 1/60·60 → 1. */
const tidy = (value: number) => String(Number(value.toPrecision(12)));

function rowsOf(targets: readonly RobotsTarget[]): TargetRow[] {
  return targets.map(({ itemId, ratePerSecond, unit }) =>
    (unit === 'minute' ? newRow(itemId, tidy(ratePerSecond * 60), 'minute') : newRow(itemId, tidy(ratePerSecond))));
}

/** An empty or wrong rate field gives 0: the engine answers `ROBOTS_TARGET_INVALID`, and the form keeps the player's text. */
function targetsOf(rows: readonly TargetRow[]): RobotsTarget[] {
  return rows.map((row) => {
    const rate = rowRatePerSecond(row);
    return { itemId: row.itemId, ratePerSecond: Number.isFinite(rate) ? rate : 0, ...(row.unit === 'minute' && { unit: 'minute' as const }) };
  });
}

const sameTargets = (a: readonly RobotsTarget[], b: readonly RobotsTarget[]) => a.length === b.length
  && a.every((target, index) => target.itemId === b[index]!.itemId && target.ratePerSecond === b[index]!.ratePerSecond && target.unit === b[index]!.unit);

/** The request without empty fields: the link's JSON carries no `undefined`. */
function withField<K extends keyof RobotsRequest>(request: RobotsRequest, key: K, value: RobotsRequest[K] | undefined): RobotsRequest {
  const next: Record<string, unknown> = { ...request };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next as unknown as RobotsRequest;
}

function RobotsForm({ value, onChange, advanced }: KindFormProps<RobotsRequest>) {
  const { locale, t, item, entity, number } = useI18n();
  const text = (key: RobotsMessageKey, params?: MessageParams) => interpolate(robotsMessages[locale][key], params);
  const gameId = value.gameData ?? 'base';
  const { game: loaded, load } = useKindGameData(gameId);
  const game = loaded ?? baseGameData;
  const suppliedItems = advanced ? value.suppliedItems : undefined;
  const context = useMemo<GameDataContextValue>(() => {
    if (game.id !== 'space-age' || value.surfaceId === undefined) return { game };
    const producible = surfaceProducible(game, value.surfaceId, suppliedItems);
    return { game, surfaceId: value.surfaceId, ...(suppliedItems && { suppliedItems }), ...(producible && { producible }) };
  }, [game, value.surfaceId, suppliedItems]);
  const machineGroups = machineGroupsFor(game, value.surfaceId);
  const choices = choicesOf(game);
  const [rows, setRows] = useState<TargetRow[]>(() => rowsOf(value.targets));

  // A request changed from outside (link, kind switch) replaces the rows; the form's own edits do not.
  useEffect(() => {
    setRows((current) => (sameTargets(targetsOf(current), value.targets) ? current : rowsOf(value.targets)));
  }, [value.targets]);

  function changeRows(next: TargetRow[]) {
    setRows(next);
    onChange({ ...value, targets: targetsOf(next) });
  }

  const supplied = value.suppliedItems ?? [];
  const setSupplied = (next: readonly string[]) => onChange(withField(value, 'suppliedItems', next.length ? next : undefined));

  function addSupplied() {
    const used = new Set([...supplied, ...value.targets.map(({ itemId }) => itemId)]);
    const next = game.items.find(({ id, isFluid }) => !isFluid && !used.has(id));
    if (next) setSupplied([...supplied, next.id]);
  }

  return (
    <GameDataProvider value={context}><div className="kind-form">
      <TargetsForm rows={rows} onChange={changeRows} />
      <GameDataSwitch value={gameId} {...(load && { load })} onChange={(next) => { if (next !== gameId) onChange(changeGame(value, next)); }}
        surfaces={robotSurfaces(game.catalog.listSurfaces?.() ?? [])} {...(value.surfaceId !== undefined && { surfaceId: value.surfaceId })}
        {...(loaded && value.gameData && { onSurface: (surfaceId: string) => onChange(withField({ ...value, surfaceId }, 'machines', undefined)) })} />
      <ResearchLevel packs={value.sciencePacks} onChange={(packs) => onChange(withField(value, 'sciencePacks', packs))} />
      <KindMoreSettings advanced={advanced} chosen={[
        supplied.length > 0 && `${text('form.supplied.legend')}: ${number(supplied.length)}`,
        ...Object.values(value.machines ?? {}).map(entity), ...robotPrototypeFields.map((field) => value[field] && entity(value[field]))
      ]}>
        {advanced && <>
          <fieldset className="fields">
            <legend>{text('form.supplied.legend')}</legend>
            <p className="small muted">{text('form.supplied.hint')}</p>
            {supplied.map((itemId, index) => (
              <div className="target-item" key={`${index}-${itemId}`}>
                <label className="visually-hidden" htmlFor={`robots-supplied-${index}`}>{text('form.supplied.item')}</label>
                <ItemPicker id={`robots-supplied-${index}`} value={itemId}
                  onChange={(next) => setSupplied(supplied.map((id, at) => (at === index ? next : id)))} />
                <button type="button" className="icon-button" aria-label={text('form.supplied.remove', { item: item(itemId) })}
                  onClick={() => setSupplied(supplied.filter((_, at) => at !== index))}><Icon name="close" /></button>
              </div>
            ))}
            <button type="button" className="link-button" onClick={addSupplied}>{text('form.supplied.add')}</button>
          </fieldset>
          <fieldset className="fields">
            <legend>{text('form.machines.legend')}</legend>
            {machineGroups.map(({ role, machines }) => (
              <label className="field-row" key={role}><span>{roleLabels[role] ? t(roleLabels[role]) : humanizeId(role)}</span>
                <select value={value.machines?.[role] ?? ''} onChange={(event) => {
                  const rest = Object.fromEntries(Object.entries(value.machines ?? {}).filter(([key]) => key !== role));
                  const machinesNext = event.currentTarget.value ? { ...rest, [role]: event.currentTarget.value } : rest;
                  onChange(withField(value, 'machines', Object.keys(machinesNext).length ? machinesNext : undefined));
                }}>
                  <option value="">{text('form.prototypes.auto')}</option>
                  {machines.map((id) => <option key={id} value={id}>{entity(id)}</option>)}
                </select>
              </label>
            ))}
          </fieldset>
          <fieldset className="fields">
            <legend>{text('form.prototypes.legend')}</legend>
            {robotPrototypeFields.filter((field) => choices[field].length > 1 || value[field] !== undefined).map((field) => (
              <label className="field-row" key={field}><span>{text(`form.${field}`)}</span>
                <select value={value[field] ?? ''}
                  onChange={(event) => onChange(withField(value, field, event.currentTarget.value || undefined))}>
                  <option value="">{text('form.prototypes.auto')}</option>
                  {[...new Set([...choices[field], ...(value[field] ? [value[field]] : [])])].map((id) => (
                    <option key={id} value={id}>{entity(id)}</option>
                  ))}
                </select>
              </label>
            ))}
          </fieldset>
        </>}
      </KindMoreSettings>
    </div></GameDataProvider>
  );
}

export const robotsKindUi: FactoryKindUi<RobotsRequest> = {
  id: 'robots',
  Form: RobotsForm,
  messages: robotsMessages
};
