import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { useGameAssets } from '../graphics/GameAssets';
import type { GraphicsMode } from '../graphics/GameAssets';
import type { SpriteImportErrorCode } from '../graphics/userGameSprites';
import { useI18n } from '../i18n/I18nProvider';
import type { MessageKey } from '../i18n/messages';
import { Icon } from './Icon';
import { Menu } from './Menu';

const errorKeys: Readonly<Record<SpriteImportErrorCode, MessageKey>> = {
  'not-factorio-folder': 'graphics.errorNotFolder',
  'missing-plan': 'graphics.errorMissingPlan',
  'missing-graphics': 'graphics.errorMissingGraphics',
  'canvas-unavailable': 'graphics.errorCanvas'
};

/** Typical game folders: we show the path for the user's system. */
function defaultGameFolder(): string {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  if (/Mac/.test(agent)) return '~/Library/Application Support/Steam/steamapps/common/Factorio';
  if (/Linux|X11/.test(agent)) return '~/.steam/steam/steamapps/common/Factorio';
  return 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Factorio';
}
const folder = defaultGameFolder();

/**
 * The "Graphics" menu in the site header: mode choice (`Own sprites` / `Game sprites` / `Schematic`)
 * and one-click loading of game sprites: the button opens the system folder picker at once, and the window under it
 * shows a hint and progress. The folder is read through a plain file input, not `showDirectoryPicker`: Chrome does not let
 * it open `Program Files`, where Steam is usually installed. Everything stays in the browser, nothing goes to a server.
 */
export function GraphicsControl() {
  const { t, number } = useI18n();
  const {
    mode, setMode, hasOwnSprites, hasGameSprites, gameVersion, gameEntityCount, gameIconCount,
    importProgress, importError, clearImportError, importFromFiles, clearGameSprites
  } = useGameAssets();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  // The system dialog is already closed, but the browser is still listing the folder's files: several seconds for the full game.
  const [scanning, setScanning] = useState(false);
  const titleId = useId();
  const busy = importProgress !== null;

  useEffect(() => {
    const input = inputRef.current;
    if (input) {
      input.setAttribute('webkitdirectory', '');
      input.setAttribute('directory', '');
    }
    const stop = () => setScanning(false);
    input?.addEventListener('cancel', stop);
    return () => input?.removeEventListener('cancel', stop);
  }, []);

  function openDialog() {
    clearImportError();
    // The menu closes and focus moves to its button: after the dialog the browser returns focus right there.
    if (menuRef.current?.open) {
      menuRef.current.open = false;
      menuRef.current.querySelector('summary')?.focus();
    }
    dialogRef.current?.showModal?.();
  }

  async function copyFolder() {
    try {
      await navigator.clipboard.writeText(folder);
      setCopied(true);
    } catch {
      // Clipboard unavailable: the path can be selected and copied by hand.
    }
  }

  function closeDialog() {
    dialogRef.current?.close?.();
  }

  function pickFolder() {
    clearImportError();
    setScanning(false);
    window.addEventListener('focus', () => setScanning(true), { once: true });
    inputRef.current?.click();
  }

  /** One click: the progress window and on top of it the folder picker at once. */
  function loadGameSprites() {
    openDialog();
    pickFolder();
  }

  function handleFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = event.currentTarget.files;
    setScanning(false);
    if (files?.length) void importFromFiles(files).then((done) => { if (done) closeDialog(); });
    event.currentTarget.value = '';
  }

  const stageLabel = importProgress
    ? t(`graphics.stage.${importProgress.stage}` as MessageKey, {
      done: number(importProgress.done),
      total: number(importProgress.total)
    })
    : undefined;

  return (
    <div className="graphics-control">
      <Menu label={t('graphics.label')} detailsRef={menuRef}>
        <label className="field-row">
          <span>{t('view.menu')}</span>
          <select aria-label={t('graphics.label')} value={mode}
            onChange={(event) => {
              const next = event.currentTarget.value as GraphicsMode;
              // No game sprites yet: the choice leads to where they are loaded.
              if (next === 'game' && !hasGameSprites) loadGameSprites();
              else setMode(next);
            }}>
            <option value="own" disabled={!hasOwnSprites && hasGameSprites}>{t('graphics.modeOwn')}</option>
            <option value="game">{t(hasGameSprites ? 'graphics.modeGame' : 'graphics.modeGameLoad')}</option>
            <option value="schematic">{t('graphics.modeSchematic')}</option>
          </select>
        </label>
        <button type="button" className="quiet" onClick={hasGameSprites ? openDialog : loadGameSprites}>
          {t(hasGameSprites ? 'graphics.manageButton' : 'graphics.loadButton')}
        </button>
      </Menu>

      <dialog ref={dialogRef} className="graphics-dialog" aria-labelledby={titleId}
        onClick={(event) => { if (event.target === dialogRef.current) closeDialog(); }}>
        <div className="graphics-dialog-body">
          <header className="graphics-dialog-header">
            <h2 id={titleId}>{t('graphics.dialogTitle')}</h2>
            <button type="button" className="icon-button" aria-label={t('graphics.close')} onClick={closeDialog}><Icon name="close" /></button>
          </header>

          <p className="graphics-lead">{t('graphics.dialogIntro')}</p>
          <div className="graphics-hint muted">
            <p>{t('graphics.folderHint')}</p>
            <div className="graphics-path">
              <code>{folder}</code>
              <button type="button" className="secondary" onClick={() => void copyFolder()}>{t(copied ? 'graphics.pathCopied' : 'graphics.copyPath')}</button>
            </div>
            <p>{t('graphics.folderSteam')}</p>
          </div>

          {hasGameSprites && (
            <div className="graphics-status" role="status">
              <p>
                {t('graphics.loaded', {
                  version: gameVersion ?? '?',
                  entities: number(gameEntityCount ?? 0),
                  icons: number(gameIconCount ?? 0)
                })}
              </p>
              <div className="graphics-status-actions">
                <button type="button" className="secondary" disabled={busy || mode === 'game'} onClick={() => setMode('game')}>
                  {t('graphics.useGame')}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => void clearGameSprites()}>
                  {t('graphics.remove')}
                </button>
              </div>
            </div>
          )}

          <div className="graphics-import-actions">
            <button type="button" className="primary" disabled={busy} onClick={pickFolder}>
              {t(busy ? 'graphics.importing' : 'graphics.chooseFolder')}
            </button>
            <input ref={inputRef} className="visually-hidden" type="file" multiple onChange={handleFiles}
              aria-label={t('graphics.chooseFolder')} />
          </div>

          {scanning && !busy && (
            <div className="graphics-progress" role="status">
              <progress />
              <span>{t('graphics.scanning')}</span>
            </div>
          )}

          {stageLabel && (
            <div className="graphics-progress" role="status">
              <progress max={Math.max(1, importProgress!.total)} value={importProgress!.done} />
              <span>{stageLabel}</span>
            </div>
          )}

          {importError && <p className="error-text" role="alert">{t(errorKeys[importError])}</p>}

          <p className="graphics-privacy muted">{t('graphics.privacy')}</p>
        </div>
      </dialog>
    </div>
  );
}
