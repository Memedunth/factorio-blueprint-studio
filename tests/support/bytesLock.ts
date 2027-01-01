import { createHash } from 'node:crypto';

/** `tests/golden/blueprint-bytes.json`: the hashes, the engine version that gives them, and a seal over both. */
export interface BytesLock {
  engineVersion: string;
  seal: string;
  hashes: Record<string, string>;
}

export const sealOf = (engineVersion: string, hashes: Record<string, string>): string =>
  createHash('sha256').update(JSON.stringify([engineVersion, Object.entries(hashes)])).digest('hex');

/**
 * The next lock file. Links and saved results promise the same bytes within one engine version, so a changed hash needs a
 * new version; a new scenario does not.
 */
export function nextLock(previous: BytesLock, hashes: Record<string, string>, engineVersion: string): BytesLock {
  const changed = Object.keys(previous.hashes).filter((label) => label in hashes && hashes[label] !== previous.hashes[label]);
  if (changed.length > 0 && engineVersion === previous.engineVersion) {
    throw new Error(`Blueprint bytes changed within engine version ${engineVersion}: raise ENGINE_VERSION in packages/engine/src/version.ts first. Changed: ${changed.join('; ')}`);
  }
  return { engineVersion, seal: sealOf(engineVersion, hashes), hashes };
}
