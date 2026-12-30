import { useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';

/** A collapsible row: name on the left, current value on the right. The content stays in the DOM even when closed. */
export function Fold({ name, value, strong = false, className, open, onToggle, children }: {
  name: ReactNode;
  /** What is chosen now: visible without opening. */
  value?: ReactNode;
  /** The name is emphasised, like a group heading. */
  strong?: boolean;
  className?: string;
  /** Without it the row manages itself. */
  open?: boolean;
  onToggle?: (open: boolean) => void;
  children: ReactNode;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  // The page collapsed the row while focus stayed inside: it moves to the header, or the hidden field would lose it.
  useLayoutEffect(() => {
    const body = details.current?.querySelector(':scope > .fold-body');
    if (open === false && body?.contains(document.activeElement)) details.current?.querySelector('summary')?.focus();
  }, [open]);
  return (
    <details ref={details} className={className ? `fold ${className}` : 'fold'} {...(open !== undefined && { open })}
      onToggle={(event) => { if (event.target === event.currentTarget) onToggle?.(event.currentTarget.open); }}>
      <summary>{strong ? <b>{name}</b> : <span className="name">{name}</span>}<span className="value">{value}</span></summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}
