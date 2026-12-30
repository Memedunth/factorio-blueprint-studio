import type { ValidationIssue } from '@fbs/ir';
import type { KindFailure, KindIssue, KindResult } from './contract';

/**
 * Shared building blocks of the Worker halves of kinds (no React or DOM). The engine throws request errors with a `code`
 * field (`MiningRequestError`, `PowerRequestError`…): they become diagnostics with the same code so that the interface
 * translates them by the `issue.<CODE>` key; any other exception becomes raw text.
 */
export function failureFromError(error: unknown): KindFailure {
  if (error instanceof Error && typeof (error as { code?: unknown }).code === 'string') {
    const { code, message, params } = error as Error & { code: string; params?: KindIssue['params'] };
    return { kind: 'failure', issues: [{ code, severity: 'error', message, ...(params && { params }) }] };
  }
  return { kind: 'failure', issues: [], message: error instanceof Error ? error.message : String(error) };
}

export const isError = ({ severity }: ValidationIssue) => severity === 'error';

/** A failure with validation errors, or `undefined` if there are no errors. */
export function validationFailure(issues: readonly ValidationIssue[]): KindResult | undefined {
  return issues.some(isError) ? { kind: 'failure', issues: [...issues] } : undefined;
}

/** Diagnostics without repeats of the same code and text, in order of first appearance. */
export function uniqueIssues(issues: readonly ValidationIssue[]): ValidationIssue[] {
  const seen = new Set<string>();
  return issues.filter(({ code, message }) => {
    const key = `${code}\n${message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
