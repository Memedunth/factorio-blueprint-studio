import type { ProductionIntent } from '@fbs/ir';
import { useEffect, useState } from 'react';
import type { SurfaceFix, SurfaceFixes } from '../reports/surfaceAdvice';
import type { BlueprintGenerator } from './types';

/**
 * What happened to a request change: `checking` — being built in the background, `works` — the book built, `fails` — it did
 * not, `postponed` — it needs items with which the site does not yet suggest factories.
 */
export interface CheckedFix {
  fix: SurfaceFix;
  verdict: 'checking' | 'works' | 'fails' | 'postponed';
}

/** The player does not wait for a check longer: a change that did not build in this time is not offered. */
const CHECK_LIMIT_MS = 60_000;

export const fixKey = ({ bring = [], surfaceId = '' }: SurfaceFix): string => `${surfaceId}|${bring.join()}`;

/** Whether the changed request builds a book; `postponed` are items with which we do not suggest factories. */
export async function checkFix(
  generator: BlueprintGenerator, changed: ProductionIntent, postponed: ReadonlySet<string>, signal?: AbortSignal
): Promise<Exclude<CheckedFix['verdict'], 'checking'>> {
  const brought = changed.options.suppliedItems?.map(({ itemId }) => itemId) ?? [];
  if ([...brought, ...(changed.targets ?? []).map(({ itemId }) => itemId)].some((itemId) => postponed.has(itemId))) return 'postponed';
  const result = await generator.generate({ ...changed, layoutMode: 'modular' }, { planner: 'highs', ...(signal && { signal }) });
  if (result.kind !== 'success') return 'fails';
  return result.trace.graph.nodes.some(({ outputs }) => outputs.some(({ itemId }) => postponed.has(itemId))) ? 'postponed' : 'works';
}

/**
 * Request changes that really lead to a blueprint. The `surfaceFixes` checks only say that the engine will take on the
 * request, not that it will build it, so every change is first built as a book in the background, and the button appears
 * after success.
 */
export function useCheckedFixes(
  generator: BlueprintGenerator, fixes: SurfaceFixes, change: (fix: SurfaceFix) => ProductionIntent | undefined, postponed: ReadonlySet<string>
): readonly CheckedFix[] {
  const [checked, setChecked] = useState<{ fixes: SurfaceFixes; list: readonly CheckedFix[] }>();
  useEffect(() => {
    const wanted: SurfaceFix[] = [...fixes.bring ? [{ bring: fixes.bring }] : [], ...fixes.surfaceId ? [{ surfaceId: fixes.surfaceId }] : []];
    if (!wanted.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    let list: CheckedFix[] = wanted.map((fix) => ({ fix, verdict: 'checking' }));
    setChecked({ fixes, list });
    void (async () => {
      for (const fix of wanted) {
        const limit = new AbortController();
        const stop = () => limit.abort();
        signal.addEventListener('abort', stop, { once: true });
        const timer = setTimeout(stop, CHECK_LIMIT_MS);
        const changed = change(fix);
        const verdict = changed ? await checkFix(generator, changed, postponed, limit.signal).catch(() => 'fails' as const) : 'fails';
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        if (signal.aborted) return;
        list = list.map((entry) => entry.fix === fix ? { fix, verdict } : entry);
        setChecked({ fixes, list });
      }
    })();
    return () => controller.abort();
    // `change` and `postponed` come from the same request as `fixes`.
  }, [generator, fixes]);
  return checked?.fixes === fixes ? checked.list : [];
}
