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
import robotsEn from '../../i18n/locales/en/robots';
import type { MessageKey } from '../../i18n/messages';
import { useI18n } from '../../i18n/I18nProvider';
import { humanizeId } from '../../i18n/translate';
import type { MessageParams } from '../../i18n/translate';
import type { FactoryKindUi, KindFormProps } from '../contract';
import { KindMoreSettings } from '../fields';
import { kindMessages } from '../../i18n/locale';
import { kindText } from '../useKindText';
import { useKindGameData } from '../useKindGameData';
import { robotPrototypeFields, robotsKind } from './engine';
import type { RobotPrototypeField, RobotsRequest, RobotsTarget } from './engine';

type RobotsMessageKey = keyof typeof robotsEn;

const robotsMessages = kindMessages('robots', robotsEn);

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
  const text = (key: RobotsMessageKey, params?: MessageParams) => kindText(robotsMessages, locale, key, params);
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
  messages: robotsMessages,
  isBeyondAnalysis: true,
  changeGameData: changeGame
};
