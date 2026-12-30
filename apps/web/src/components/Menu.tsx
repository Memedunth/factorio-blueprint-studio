import { useRef } from 'react';
import type { ReactNode, RefObject } from 'react';
import { useDismiss } from './useDismiss';

/** A menu under a quiet button: rare actions. Closed by Escape and by a press outside it. */
export function Menu({ label, detailsRef, children }: {
  label: string;
  /** Needed only when the menu is closed from its own item. */
  detailsRef?: RefObject<HTMLDetailsElement>;
  children: ReactNode;
}) {
  const own = useRef<HTMLDetailsElement>(null);
  const details = detailsRef ?? own;
  useDismiss(details, true);
  return (
    <details className="menu" ref={details}>
      <summary className="quiet">{label}</summary>
      <div className="menu-body">{children}</div>
    </details>
  );
}
