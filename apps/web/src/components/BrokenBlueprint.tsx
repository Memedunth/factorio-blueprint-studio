import { ENGINE_VERSION } from '@fbs/engine';
import { useEffect, useState } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { useI18n } from '../i18n/I18nProvider';
import { brokenBlueprintIssue } from '../share/githubIssue';
import { sha256Hex } from '../share/sha256';
import { Fold } from './Fold';

/** "This does not work in my game": a GitHub form with the request filled in. The player reads and sends it there. */
export function BrokenBlueprint({ link, text, blueprints, improved = false }: {
  link: string;
  /** The string the copy button gives. */
  text: string;
  blueprints: number;
  improved?: boolean;
}) {
  const { t } = useI18n();
  const { catalog } = useGameData();
  const [open, setOpen] = useState(false);
  const [hashed, setHashed] = useState<{ text: string; sha256: string | undefined }>();
  // A book has millions of characters: it is hashed only for a player who opened the row.
  useEffect(() => {
    if (!open) return;
    let live = true;
    sha256Hex(text).catch(() => undefined).then((sha256) => live && setHashed({ text, sha256 }));
    return () => {
      live = false;
    };
  }, [open, text]);
  const issue = hashed?.text === text
    ? brokenBlueprintIssue({ link, engine: ENGINE_VERSION, gameData: catalog.version, sha256: hashed.sha256, blueprints, improved }) : undefined;
  return (
    <Fold name={t('report.broken')} className="broken-blueprint" open={open} onToggle={setOpen}>
      <p className="small">{t('report.what')}</p>
      <p className="small muted">{t('report.warmup')}</p>
      {issue?.linkLeftOut && <p className="small warning-text">{t('report.pasteLink')}</p>}
      {improved && <p className="small warning-text">{t('report.improved')}</p>}
      {issue && <a className="secondary" href={issue.url} target="_blank" rel="noopener">{t('report.open')}</a>}
    </Fold>
  );
}
