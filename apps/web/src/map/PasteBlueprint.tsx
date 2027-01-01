import { readSiteBlueprints, SiteBlueprintError } from '@fbs/engine';
import type { SiteBlueprint, SiteBlueprintProblem } from '@fbs/engine';
import { useEffect, useState } from 'react';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { useLabelText } from '../i18n/useLabelText';

const problems: Readonly<Record<SiteBlueprintProblem, MessageKey>> = {
  unreadable: 'map.paste.unreadable', damaged: 'map.paste.damaged', 'nothing-to-place': 'map.paste.nothing', 'old-version': 'map.paste.old',
  planner: 'map.paste.planner'
};

/** Where a blueprint was read from: `page` counts as `readSiteBlueprints` does. */
export interface PastedSource { readonly text: string; readonly page: number; readonly isBook: boolean }

/** What tells the pages of a book apart in a list: the name of the book itself, in front of each, would fill a narrow one. */
export function pageLabels(pages: readonly SiteBlueprint[]): string[] {
  const labels = pages.map(({ label }) => label);
  const book = / \/ /.exec(labels[0] ?? '');
  const start = labels[0]?.slice(0, book ? book.index + 3 : 0) ?? '';
  return labels.length > 1 && labels.every((label) => label.startsWith(start)) ? labels.map((label) => label.slice(start.length)) : labels;
}

/**
 * Field for a blueprint string. A large base's string takes megabytes, so the pasted text is read at once and does not stay
 * in the field. A book with several blueprints first asks which to take.
 */
export function PasteBlueprint({ label, action = '', onPick, onRead, onFail, offered }: {
  label: string;
  /** The button that takes the chosen blueprint of a book. */
  action?: string;
  /** `source`: none for the blueprints of `offered`. */
  onPick?: (blueprint: SiteBlueprint, source?: PastedSource) => void;
  /** Everything in the pasted string, for a page that shows the list itself; then `onPick` is not asked. */
  onRead?: (pages: readonly SiteBlueprint[], text: string) => void;
  onFail?: () => void;
  /** A book passed from the generator: its blueprints are in the list at once. */
  offered?: readonly SiteBlueprint[] | undefined;
}) {
  const { t } = useI18n();
  const labelOf = useLabelText();
  const [problem, setProblem] = useState<MessageKey>();
  const [book, setBook] = useState<readonly SiteBlueprint[]>([]);
  const [source, setSource] = useState<string>();
  const [page, setPage] = useState(0);
  useEffect(() => {
    if (!offered) return;
    setBook(offered);
    setSource(undefined);
  }, [offered]);
  const read = (text: string) => {
    setProblem(undefined);
    setBook([]);
    if (!text.trim()) return;
    try {
      const found = readSiteBlueprints(text);
      if (onRead) onRead(found, text);
      else if (found.length === 1) onPick?.(found[0]!, { text, page: 0, isBook: false });
      else {
        setBook(found);
        setSource(text);
        setPage(0);
      }
    } catch (error) {
      setProblem(problems[error instanceof SiteBlueprintError ? error.problem : 'unreadable']);
      onFail?.();
    }
  };
  return (
    <div className="map-paste">
      <label className="map-paste-field"><span className="muted">{label}</span>
        <textarea rows={2} value="" placeholder={t('map.paste.placeholder')} spellCheck={false}
          onPaste={(event) => {
            event.preventDefault();
            read(event.clipboardData.getData('text'));
          }}
          onChange={(event) => read(event.currentTarget.value)} />
      </label>
      {problem && <p className="error-text" role="alert">{t(problem)}</p>}
      {book.length > 1 && (
        <div className="map-book">
          <select aria-label={t('map.paste.page')} value={page} onChange={(event) => setPage(Number(event.currentTarget.value))}>
            {pageLabels(book).map((label, i) => <option key={i} value={i}>{labelOf(label)}</option>)}
          </select>
          <button type="button" className="secondary" onClick={() => onPick?.(book[page]!, source === undefined ? undefined : { text: source, page, isBook: true })}>{action}</button>
        </div>
      )}
    </div>
  );
}
