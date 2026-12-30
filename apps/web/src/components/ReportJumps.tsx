import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';

/** Reports in page order; a report heading has `id="<report>-heading"`. */
const reports = ['order', 'materials', 'power', 'plants', 'pollution', 'research'] as const;
export type ReportId = typeof reports[number];

/** A row of buttons above the reports: scrolls to a report and moves focus to its heading. */
export function ReportJumps({ ids }: { ids: readonly ReportId[] }) {
  const { t } = useI18n();
  function jump(id: ReportId) {
    const heading = document.getElementById(`${id}-heading`);
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    // jsdom has no such method.
    heading.scrollIntoView?.({ block: 'start' });
  }
  return (
    <nav className="report-jumps" aria-label={t('reports.jump')}>
      {reports.filter((id) => ids.includes(id)).map((id) => (
        <button key={id} type="button" className="quiet" onClick={() => jump(id)}>{t(`${id}.heading` satisfies MessageKey)}</button>
      ))}
    </nav>
  );
}
