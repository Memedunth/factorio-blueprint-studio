import { isSurfaceId } from '../catalog/gameDataId';
import type { Translator } from '../i18n/translate';
import { useI18n } from '../i18n/I18nProvider';
import { constraintText } from '../reports/constraints';
import { surfaceText } from '../reports/surface';
import type { SurfaceNote } from '../reports/surface';
import type { CheckedFix } from '../generation/useCheckedFixes';
import { fixKey } from '../generation/useCheckedFixes';
import type { MineOffer, SurfaceFix, SurfaceFixes } from '../reports/surfaceAdvice';

/** Surface name in the interface language; its ID for a surface the site does not know. */
export function surfaceName(t: Translator['t'], id: string): string {
  return isSurfaceId(id) ? t(`surface.${id}`) : id;
}

/**
 * Space Age surface diagnostics in the user's language: what the surface lacks and what in the blueprint cannot be placed
 * there. `checked` are request changes with which all targets are produced: only the one whose book is already built in the
 * background has a button. A change blocked by the request's research or recipes (`fixes.locked`) is not a button but a
 * line saying what is missing. `mines` is raw material mining.
 */
export function SurfaceNotes({ notes, fixes = {}, checked = [], mines = [], postponed = [], onFix, onMine }: {
  notes: readonly SurfaceNote[]; fixes?: SurfaceFixes; checked?: readonly CheckedFix[]; onFix?: (fix: SurfaceFix) => void;
  mines?: readonly MineOffer[]; onMine?: (mine: MineOffer) => void;
  /** Items the site does not yet suggest factories with. */
  postponed?: readonly string[];
}) {
  const i18n = useI18n();
  if (!notes.length) return null;
  const surface = (id: string) => surfaceName(i18n.t, id);
  const fixText = ({ bring, surfaceId }: SurfaceFix, verdict: CheckedFix['verdict']) => {
    const list = (bring ?? []).map(i18n.item).join(', ');
    const on = surface(surfaceId ?? '');
    switch (verdict) {
      case 'works': return bring ? i18n.t('surfaceNotes.buildBrought', { list }) : i18n.t('surfaceNotes.buildOn', { surface: on });
      case 'checking': return bring ? i18n.t('surfaceNotes.checkingBrought', { list }) : i18n.t('surfaceNotes.checkingOn', { surface: on });
      case 'fails': return bring ? i18n.t('surfaceNotes.failsBrought', { list }) : i18n.t('surfaceNotes.failsOn', { surface: on });
      case 'postponed': return i18n.t('surfaceNotes.postponed', { list: postponed.map(i18n.item).join(', ') });
    }
  };
  return (
    <section className="constraint-notes" aria-labelledby="surface-notes-heading">
      <h3 id="surface-notes-heading">{i18n.t('surfaceNotes.heading')}</h3>
      <ul className="issues">
        {notes.map((note, index) => {
          const [first, ...rest] = surfaceText(note, { ...i18n, surface });
          return (
            <li key={index} className={note.kind === 'raw-target' ? 'warning-text' : 'error-text'}>
              {first}
              {rest.map((line) => <span className="constraint-detail" key={line}>{line}</span>)}
            </li>
          );
        })}
        {fixes.locked?.map(({ surfaceId, bring = [], diagnostics }) => (
          <li key={surfaceId ?? 'bring'} className="warning-text">
            {surfaceId === undefined
              ? i18n.t('surfaceNotes.lockedBrought', { list: bring.map(i18n.item).join(', ') })
              : i18n.t('surfaceNotes.lockedOn', { surface: surface(surfaceId) })}
            {diagnostics.flatMap((diagnostic) => constraintText(diagnostic, i18n))
              .map((line) => <span className="constraint-detail" key={line}>{line}</span>)}
          </li>
        ))}
      </ul>
      {onMine && mines.map((mine) => (
        <button type="button" className="secondary" key={`${mine.surfaceId}|${mine.itemId}`} onClick={() => onMine(mine)}>
          {i18n.t('surfaceNotes.openMine', { item: i18n.item(mine.itemId), surface: surface(mine.surfaceId) })}
        </button>
      ))}
      {onFix && checked.map(({ fix, verdict }) => verdict === 'works'
        ? <button type="button" className="secondary" key={fixKey(fix)} onClick={() => onFix(fix)}>{fixText(fix, verdict)}</button>
        : <p className="muted" role="status" key={fixKey(fix)}>{fixText(fix, verdict)}</p>)}
    </section>
  );
}
