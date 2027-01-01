import { useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { GameData, GameDataId } from '../catalog/gameData';
import { useI18n } from '../i18n/I18nProvider';
import type { MessageKey } from '../i18n/messages';
import { importFactorioLabLink } from '../share/factorioLabLink';
import type { FactorioLabDropped, FactorioLabImport as ImportResult } from '../share/factorioLabLink';

/** What the import passes to the form: its state, the game data of the FactorioLab set and the Space Age surface. */
export type ImportedLink = Pick<Extract<ImportResult, { kind: 'ok' }>, 'form' | 'game' | 'surfaceId'>;

/** Same reasons together: "Quality: a, b". */
function groupDropped(dropped: readonly FactorioLabDropped[]): Array<{ code: FactorioLabDropped['code']; detail: string }> {
  const groups = new Map<FactorioLabDropped['code'], string[]>();
  for (const { code, detail } of dropped) {
    const details = groups.get(code) ?? [];
    if (detail !== undefined) details.push(detail);
    groups.set(code, details);
  }
  return [...groups].map(([code, details]) => ({ code, detail: details.join(', ') }));
}

/**
 * The "Paste a FactorioLab link" field: fills the form's targets and options from a FactorioLab link and lists what did
 * not carry over. Needs no network: parsing and FactorioLab hash lists are built into the application. A link of the
 * Space Age set first loads Space Age data through `loadGame` (lazy chunk); base-game links do not load it.
 */
export function FactorioLabImport({ onImport, loadGame }: {
  onImport: (imported: ImportedLink) => void;
  loadGame?: (id: GameDataId) => Promise<GameData>;
}) {
  const { t } = useI18n();
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult>();
  const request = useRef(0);

  async function runImport() {
    if (!link.trim()) return;
    const id = ++request.current;
    setBusy(true);
    // A link that breaks the reading is a wrong link, and the button must not stay disabled.
    const next = await importFactorioLabLink(link, loadGame).catch((): ImportResult => ({ kind: 'error', reason: 'malformed', dropped: [] }));
    if (id !== request.current) return;
    setBusy(false);
    setResult(next);
    if (next.kind === 'ok') onImport({ form: next.form, game: next.game, ...(next.surfaceId !== undefined && { surfaceId: next.surfaceId }) });
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Enter in the field imports the link rather than submitting the generation form.
    if (event.key !== 'Enter') return;
    event.preventDefault();
    void runImport();
  }

  const dropped = result ? groupDropped(result.dropped) : [];
  return (
    <details className="flab-import">
      <summary className="link-button">{t('flab.summary')}</summary>
      <div className="fold-body">
        <div className="flab-row">
          <input id="flab-link" type="url" inputMode="url" value={link} aria-label={t('flab.label')} placeholder={t('flab.placeholder')}
            onChange={(event) => setLink(event.currentTarget.value)} onKeyDown={onKeyDown} aria-describedby="flab-status" />
          <button type="button" className="secondary" onClick={() => void runImport()} disabled={busy || !link.trim()}>{t('flab.import')}</button>
        </div>
        <div id="flab-status" role="status">
          {result?.kind === 'ok' && <p className="muted">{t('flab.imported', { count: result.intent.targets?.length ?? 0, dataset: result.dataset })}</p>}
          {result?.kind === 'error' && (
            <p className="error-text">{t(`flab.error.${result.reason}` as MessageKey, { detail: result.detail ?? '' })}</p>
          )}
          {dropped.length > 0 && (
            <>
              <p className="warning-text">{t('flab.droppedHeading')}</p>
              <ul className="issues flab-dropped">
                {dropped.map(({ code, detail }) => (
                  <li key={code} className="warning-text">{t(`flab.drop.${code}` as MessageKey, { detail })}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      </div>
    </details>
  );
}
