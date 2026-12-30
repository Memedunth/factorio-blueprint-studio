import type { ProductionIntent } from '@fbs/ir';
import type { PlannerId } from './planner';

/**
 * Memory of work that killed the page. Chrome closes a Worker that ran out of memory together with the whole tab: there is
 * no failure event, and a reloaded page would start the same from the address and crash again.
 */
export interface CrashGuard {
  /** Whether the tab crashed on this work. Answers "yes" once per page lifetime: a repeated request from the player is a new attempt. */
  crashed(work: string): boolean;
  /** Work has started; the returned function is called when it ends, however it ends. */
  begin(work: string): () => void;
}

/** The same work is the same request with the same planner. */
export const workKey = (intent: ProductionIntent, planner: PlannerId = 'linear'): string => JSON.stringify([planner, intent]);

/**
 * A guard in tab storage (`sessionStorage` survives a crash and disappears with the tab). The record stays only when the
 * page vanished without `pagehide`: navigation, reload and closing remove it. Without storage there is no guard.
 */
export function createCrashGuard(name: string, storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined,
  page: Pick<EventTarget, 'addEventListener'>): CrashGuard {
  const key = `fbs.running.${name}`;
  const attempt = <T>(use: (storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) => T): T | undefined => {
    try {
      return storage && use(storage);
    } catch {
      return undefined;
    }
  };
  let left = attempt((store) => store.getItem(key)) ?? undefined;
  let current: symbol | undefined;
  const forget = () => {
    current = undefined;
    attempt((store) => store.removeItem(key));
  };
  page.addEventListener('pagehide', () => {
    if (current) forget();
  });
  return {
    crashed(work) {
      const same = left === work;
      left = undefined;
      return same;
    },
    begin(work) {
      const mine = current = Symbol(name);
      attempt((store) => store.setItem(key, work));
      return () => {
        if (current === mine) forget();
      };
    }
  };
}
