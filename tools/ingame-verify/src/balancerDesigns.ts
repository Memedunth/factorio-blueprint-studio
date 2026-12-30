import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { balancers } from '@fbs/data';
import type { BalancerDesign } from '@fbs/data';

/**
 * Optional set of 1…9 → 1…9 balancers in the same format as `BalancerDesign`. Third-party designs without a licence do
 * not go into the repository, so the file exists only locally, under `.gitignore`.
 */
export const localBalancersFile = path.resolve('tools/ingame-verify/.work/balancers.json');

export const hasLocalBalancers = existsSync(localBalancersFile);

/** Designs for the stand: the local set, and without it our own two (1 → 2 and 2 → 1) from `packages/data`. */
export const standBalancers: readonly BalancerDesign[] = hasLocalBalancers
  ? JSON.parse(readFileSync(localBalancersFile, 'utf8')) as BalancerDesign[]
  : balancers;
