import { useGameAssets } from '../graphics/GameAssets';
import { useI18n } from '../i18n/I18nProvider';

/** A note under the schematic when sprites are off: you can turn your own ones back on or load the Factorio folder. */
export function SchematicNote() {
  const { t } = useI18n();
  const { hasOwnSprites, mode } = useGameAssets();
  if (mode === 'schematic' && hasOwnSprites) {
    return <p className="small muted">{t('graphics.schematicActive')}</p>;
  }
  return <p className="small muted">{t(import.meta.env.DEV ? 'drawing.schematicNoteDev' : 'drawing.schematicNote')}</p>;
}
