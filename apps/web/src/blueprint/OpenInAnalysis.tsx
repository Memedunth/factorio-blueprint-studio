import type { SpatialBlueprintIR } from '@fbs/ir';
import { useState } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { useProductName } from '../components/useBlockName';
import { useI18n } from '../i18n/I18nProvider';
import { analysisHref } from './analysisRoute';

/** Button of a result: passes the blueprint to the "Analysis" page and opens it. */
export function OpenInAnalysis({ spatial, text, page = 0, name, ore }: {
  /** The blueprint on screen. */
  spatial: SpatialBlueprintIR;
  /** Its string, or a book with it. */
  text: string;
  /** Its number in the book. */
  page?: number;
  /** What to call it there, if its products do not say. */
  name?: string;
  /** What its drills stand on: a blueprint does not tell. */
  ore?: string | undefined;
}) {
  const { t } = useI18n();
  const { catalog } = useGameData();
  const nameOf = useProductName();
  const [failed, setFailed] = useState(false);
  const open = async () => {
    const isPassed = await import('./passToAnalysis').then(({ passToAnalysis }) => passToAnalysis({ spatial, catalog, ore, label: nameOf(spatial, name), text, page }), () => false);
    if (isPassed) window.location.href = analysisHref(window.location);
    else setFailed(true);
  };
  return (
    <>
      <button className="secondary" type="button" onClick={() => void open()}>{t('analysis.open')}</button>
      {failed && <p className="error-text" role="alert">{t('analysis.notPassed')}</p>}
    </>
  );
}
