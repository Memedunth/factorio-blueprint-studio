import type { ProductionNode, ValidationIssue } from '@fbs/ir';

/**
 * A known false alarm of the validator that can be accepted explicitly (`--allow THROUGHPUT_LOCAL_SUPPLY`).
 *
 * `THROUGHPUT_LOCAL_SUPPLY` compares the local supply with the full speed of consumers even when another ingredient
 * holds them back. The alarm is accepted only if the supply covers the planned consumption of the item in this
 * blueprint — the sum of the inputs of the plan nodes.
 */
export const TOLERABLE = ['THROUGHPUT_LOCAL_SUPPLY'] as const;

const localSupply = /^Local (\S+) supply can deliver ([\d.]+) of ([\d.]+) items\/s/;

export interface Tolerated {
  code: string;
  itemId: string;
  supply: number;
  demanded: number;
  planned: number;
}

/** An error that can be accepted: supply, the validator's requirement and the planned consumption. `undefined` — a real error. */
export function tolerated(issue: ValidationIssue, production: readonly ProductionNode[], allow: readonly string[]): Tolerated | undefined {
  if (!allow.includes(issue.code) || !(TOLERABLE as readonly string[]).includes(issue.code)) return undefined;
  const match = localSupply.exec(issue.message);
  if (!match) return undefined;
  const [, itemId, supply, demanded] = match as unknown as [string, string, string, string];
  const planned = production.reduce((sum, { inputs }) => sum + inputs.filter((flow) => flow.itemId === itemId).reduce((rate, flow) => rate + flow.ratePerSec, 0), 0);
  // Compared at the precision of the message (three digits).
  return Number(supply) + 5e-4 >= planned ? { code: issue.code, itemId, supply: Number(supply), demanded: Number(demanded), planned } : undefined;
}

/** Real errors and accepted alarms. */
export function splitErrors(issues: readonly ValidationIssue[], production: readonly ProductionNode[], allow: readonly string[] = []) {
  const errors = issues.filter(({ severity }) => severity === 'error');
  const accepted = errors.flatMap((issue) => {
    const known = tolerated(issue, production, allow);
    return known ? [known] : [];
  });
  return { errors: errors.filter((issue) => !tolerated(issue, production, allow)), accepted };
}
