import type { DatasetCatalog } from '@fbs/data';
import type { BeltTier, CardinalDir } from '@fbs/ir';
import { availableBeltTiers } from '../catalog/gameCatalog';
import { baseGameData } from '../catalog/gameData';
import type { GameDataId } from '../catalog/gameData';
import { useI18n } from '../i18n/I18nProvider';
import { kindMessages } from '../i18n/locale';
import type { MessageKey } from '../i18n/messages';
import { IdSelect, KindMoreSettings, NumberField } from '../kinds/fields';
import { drillChoices, moduleChoices, poleChoices } from '../kinds/mining/choices';
import { miningLimits } from '../kinds/mining/engine';
import { useKindText } from '../kinds/useKindText';
import type { OreOptions } from './fieldBuilder';
import english from '../i18n/locales/en/mining';

const messages = kindMessages('mining', english);
const beltLimits = [1, 2, 3, 4, 5, 6];
const sideKeys = { N: 'map.oreSide.N', E: 'map.oreSide.E', S: 'map.oreSide.S', W: 'map.oreSide.W' } as const satisfies Record<CardinalDir, MessageKey>;

/**
 * Belts of a field that must give a rate; `undefined` — the whole patch. Lines on a real patch are short, so each is taken
 * for half a belt.
 */
export function beltsFor(catalog: DatasetCatalog, { beltTier }: OreOptions, ratePerSecond: number): number | undefined {
  const count = Math.ceil(ratePerSecond / (catalog.getBeltThroughput(beltTier) / 2));
  return beltLimits.includes(count) ? count : undefined;
}

/** What a field on this resource is built with: the player's choices where they fit, and usual things of their game. */
export function oreOptionsFor(catalog: DatasetCatalog, { gameId, planet, resourceId, beltTier }: {
  gameId: GameDataId; planet: string; resourceId: string; beltTier: BeltTier | undefined;
}, chosen: Partial<OreOptions>): OreOptions | undefined {
  const resource = catalog.getResource(resourceId);
  const drills = drillChoices(catalog, resource, planet);
  const [usual] = gameId === 'base' ? drillChoices(baseGameData.catalog, baseGameData.catalog.getResource(resourceId)) : drills;
  const drill = drills.find(({ id }) => id === chosen.drillId) ?? drills.find(({ id }) => id === usual?.id) ?? drills[0];
  return drill && { beltTier: beltTier ?? availableBeltTiers(catalog)[0]!, productivityLevel: 0, ...chosen, drillId: drill.id };
}

/** Belt, drill, modules, poles and research of a field on an ore patch: the names are those of the "Mining" form. */
export function OreForm({ catalog, planet, resourceId, value, onChange }: {
  catalog: DatasetCatalog;
  planet: string;
  resourceId: string;
  value: OreOptions;
  onChange: (value: OreOptions) => void;
}) {
  const { t, entity, number } = useI18n();
  const kt = useKindText(messages);
  const drills = drillChoices(catalog, catalog.getResource(resourceId), planet);
  /** A choice taken back leaves no key. */
  const set = (patch: { [Key in keyof OreOptions]?: OreOptions[Key] | undefined }) =>
    onChange(Object.fromEntries(Object.entries({ ...value, ...patch }).filter(([, choice]) => choice !== undefined)) as unknown as OreOptions);
  return <>
    <label className="field-row"><span>{t('options.belt')}</span>
      <select value={value.beltTier} onChange={(event) => set({ beltTier: event.currentTarget.value as BeltTier })}>
        {availableBeltTiers(catalog).map((tier) => (
          <option key={tier} value={tier}>{t('options.beltOption', { name: t(`belt.${tier}`), rate: number(catalog.getBeltThroughput(tier)) })}</option>
        ))}
      </select>
    </label>
    <label className="field-row"><span>{kt('form.drill')}</span>
      <select value={value.drillId} onChange={(event) => set({ drillId: event.currentTarget.value })}>
        {drills.map(({ id }) => <option key={id} value={id}>{entity(id)}</option>)}
      </select>
    </label>
    <label className="field-row"><span>{t('map.oreSide')}</span>
      <select value={value.outputSide ?? ''} onChange={(event) => set({ outputSide: (event.currentTarget.value || undefined) as CardinalDir | undefined })}>
        <option value="">{t('map.oreSideAny')}</option>
        {(Object.keys(sideKeys) as CardinalDir[]).map((side) => <option key={side} value={side}>{t(sideKeys[side])}</option>)}
      </select>
    </label>
    <KindMoreSettings advanced={false} chosen={[
      value.maxBelts !== undefined && `${t('map.oreBelts')}: ${number(value.maxBelts)}`, value.productivityLevel > 0 && `${kt('form.productivity')}: ${number(value.productivityLevel)}`,
      value.moduleId && entity(value.moduleId), value.poleId && entity(value.poleId)
    ]}>
      <label className="field-row"><span>{t('map.oreBelts')}</span>
        <select value={value.maxBelts ?? ''} onChange={(event) => set({ maxBelts: Number(event.currentTarget.value) || undefined })}>
          <option value="">{t('map.oreBeltsAll')}</option>
          {beltLimits.map((count) => <option key={count} value={count}>{number(count)}</option>)}
        </select>
      </label>
      <NumberField label={kt('form.productivity')} value={value.productivityLevel} integer min={0} max={miningLimits.productivityLevel}
        invalidText={kt('form.invalid')} onChange={(productivityLevel) => set({ productivityLevel })} />
      <IdSelect label={kt('form.module')} value={value.moduleId} choices={moduleChoices(catalog)} automatic={kt('form.noModules')} onChange={(moduleId) => set({ moduleId })} />
      <IdSelect label={kt('form.pole')} value={value.poleId} choices={poleChoices(catalog).map(({ id }) => id)} automatic={kt('form.automatic')} onChange={(poleId) => set({ poleId })} />
    </KindMoreSettings>
  </>;
}
