import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useGameAssets } from '../graphics/GameAssets';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18nProvider';
import { downloadFile, fileNamePart } from './downloadFile';
import { GameIcon } from './GameIcon';
import { Icon } from './Icon';
import { useClipboard } from './useClipboard';
import { useDismiss } from './useDismiss';
import { shortcutAria, shortcutText, useShortcut } from './useShortcut';

/** State in the bottom row: a short heading and one line of explanation (`<p className="small muted">`) or progress. */
export function StatusLine({ tone, title, children }: { tone?: 'ok' | 'warning' | 'error'; title: ReactNode; children?: ReactNode }) {
  const color = tone && { ok: 'success-text', warning: 'warning-text', error: 'error-text' }[tone];
  return (
    <div className="status" role="status">
      <b>{color && <span className={color}><Icon name={tone === 'ok' ? 'ok' : 'problem'} /></span>}{title}</b>
      {children}
    </div>
  );
}

/** "Details" and "How to run": a sheet over the bottom row. Sheets with the same `name` close each other. */
export function Sheet({ label, name, open, onToggle, children }: {
  label: string;
  name: string;
  /** Without it the sheet manages itself. */
  open?: boolean;
  onToggle?: (open: boolean) => void;
  children: ReactNode;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  useDismiss(details, false);
  return (
    <details className="sheet" name={name} ref={details} {...(open !== undefined && { open })}
      onToggle={(event) => { if (event.target === event.currentTarget) onToggle?.(event.currentTarget.open); }}>
      <summary className="quiet">{label}</summary>
      <div className="sheet-body">{children}</div>
    </details>
  );
}

/** Workshops or city blocks above the blueprint: `children` are `<li>` items with buttons, `action` is composing into one factory. */
export function PieceStrip({ headingId, heading, count, action, children }: {
  headingId: string;
  heading: string;
  count: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  const { number } = useI18n();
  return (
    <div className="pieces">
      <h3 className="visually-hidden" id={headingId}>{heading} <span>{number(count)}</span></h3>
      <ul className="blocks" aria-labelledby={headingId} tabIndex={0}>{children}</ul>
      {action}
    </div>
  );
}

/** An item with a ready rate label. */
export interface FlowRate {
  readonly itemId: string;
  readonly rate: string;
}

function Flow({ heading, rates }: { heading: string; rates: readonly FlowRate[] }) {
  const { item } = useI18n();
  const { graphics } = useGameAssets();
  if (!rates.length) return null;
  return (
    <div className="flow">
      <h3>{heading}</h3>
      <dl>
        {rates.map(({ itemId, rate }) => {
          const name = item(itemId);
          return (
            <div key={itemId} title={name}>
              <dt><GameIcon graphics={graphics} id={itemId} size={20} /><span className="name">{name}</span></dt>
              <dd>{rate}</dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

/** What to bring to the factory and what it gives. */
export function FlowStrip({ bring, get }: { bring: readonly FlowRate[]; get: readonly FlowRate[] }) {
  const { t } = useI18n();
  if (!bring.length && !get.length) return null;
  return (
    <div className="flows">
      <Flow heading={t('result.rawInputs')} rates={bring} />
      <Flow heading={t('result.targetOutput')} rates={get} />
    </div>
  );
}

/** From this length on, the site reminds of the file: some players report trouble with pasting very long strings. */
const longText = 250_000;

/** Beside "In the game press Import string" for a very long string; nothing for the others. */
export function LongStringNote({ text }: { text: string | undefined }) {
  const { t } = useI18n();
  return text !== undefined && text.length > longText ? <p className="small muted">{t('copy.long')}</p> : null;
}

/**
 * The single main copy button, and beside it the same string as a text file. The place is stable: with nothing to copy the
 * buttons are disabled and the status line says why.
 * Shows "Copied" for two seconds; a new blueprint (`text`) brings the normal label back at once.
 */
export function CopyMain({ text, label, done, file, next = false, onFailed }: {
  /** Blueprint string; without it the buttons are disabled. */
  text: string | undefined;
  /** What the text file is named after: a blueprint ID. */
  file?: string | undefined;
  label: string;
  /** What a screen reader hears after copying. */
  done: MessageKey;
  /** Copying is the next step: the button is orange. */
  next?: boolean;
  onFailed?: () => void;
}) {
  const { t } = useI18n();
  const { copy, copying, copied, failed, reset, status } = useClipboard();
  useEffect(reset, [reset, text]);
  const button = useShortcut('C');
  // The button is not disabled while copying, so as not to lose keyboard focus.
  async function run() {
    if (text === undefined || copying) return;
    if (!await copy(text, done)) onFailed?.();
  }
  return (
    <div className="copy-main">
      <button ref={button} type="button" className={next ? 'primary is-next' : 'primary'} disabled={text === undefined}
        title={t('copy.keys', { keys: shortcutText('C') })} aria-keyshortcuts={shortcutAria('C')} onClick={() => void run()}>
        <Icon name={copied ? 'ok' : 'copy'} />{copied ? t('copy.short') : label}
      </button>
      <button type="button" className="icon-button" disabled={text === undefined} aria-label={t('copy.file')} title={t('copy.file')}
        onClick={() => { if (text !== undefined) downloadFile(new Blob([text], { type: 'text/plain' }), `factorio-${fileNamePart(file ?? 'blueprint')}.txt`); }}>
        <Icon name="save" />
      </button>
      <div className={failed ? 'copy-note' : 'visually-hidden'}>{status}</div>
    </div>
  );
}

/** Copies the chosen workshop or city block: an icon attached to the right of its button. */
export function CopyPiece({ text, label, done, onFailed }: { text: string; label: string; done: MessageKey; onFailed?: () => void }) {
  const { copy, copying, copied, failed, reset, status } = useClipboard();
  useEffect(reset, [reset, text]);
  async function run() {
    if (!copying && !await copy(text, done)) onFailed?.();
  }
  return (
    <>
      <button type="button" className="icon-button" aria-label={label} title={label} onClick={() => void run()}>
        <Icon name={copied ? 'ok' : failed ? 'problem' : 'copy'} />
      </button>
      <div className="visually-hidden">{status}</div>
    </>
  );
}

/** The quiet "Link" button in the bottom row. */
export function CopyLink({ link }: { link: string }) {
  const { t } = useI18n();
  const { copy, copying, copied, failed, reset, status } = useClipboard();
  useEffect(reset, [reset, link]);
  return (
    <>
      <button type="button" className="quiet" aria-label={t('link.copy')} onClick={() => { if (!copying) void copy(link, 'link.copied'); }}>
        {t(copied ? 'copy.short' : 'link.short')}
      </button>
      <div className={failed ? 'copy-note' : 'visually-hidden'}>{status}</div>
    </>
  );
}
