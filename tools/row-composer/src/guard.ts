import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { constants, freemem, setPriority } from 'node:os';
import path from 'node:path';
import { workRoot } from './ingame.js';

/** This many search processes run at once unless `--jobs` says otherwise: the search must not disturb the person at the machine. */
export const DEFAULT_JOBS = 2;
/** With less free memory the search does not start. */
const minFreeGB = 4;

export class SearchRefused extends Error {}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Takes one of `jobs` search slots of this worktree and lowers the process priority. A slot is a file with a PID in
 * `.work/slots`, so the limit holds also when processes are started separately from a shell. An abandoned slot (the
 * process has exited) is freed.
 */
export function claimSearchSlot(jobs: number): () => void {
  if (freemem() < minFreeGB * 2 ** 30) {
    throw new SearchRefused(`Free memory ${(freemem() / 2 ** 30).toFixed(1)} GB, the search needs at least ${minFreeGB} GB`);
  }
  const directory = path.join(workRoot, 'slots');
  mkdirSync(directory, { recursive: true });
  for (let index = 0; index < jobs; index++) {
    const file = path.join(directory, `${index}.pid`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = openSync(file, 'wx');
        writeSync(handle, String(process.pid));
        closeSync(handle);
        setPriority(constants.priority.PRIORITY_LOW);
        return () => rmSync(file, { force: true });
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
        if (alive(Number(readFileSync(file, 'utf8')))) break;
        rmSync(file, { force: true });
      }
    }
  }
  throw new SearchRefused(`Already running ${jobs} search processes (limit --jobs ${jobs}); wait for them to finish`);
}
