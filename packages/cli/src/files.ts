import { statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { BlueprintError } from './request.js';

export function statOf(path: string): ReturnType<typeof statSync> | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

const alreadyThere = (path: string) => `The file ${path} already exists and was not changed.`;

/** Before the work, because a large blueprint takes minutes. */
export function checkOutput(path: string): void {
  if (statOf(path)) throw new BlueprintError(alreadyThere(path));
  if (!statOf(dirname(path))?.isDirectory()) throw new BlueprintError(`There is no folder ${dirname(path)}.`);
}

/** Writes a blueprint string to a new file; an existing one stays as it is. */
export function save(path: string, blueprint: string): void {
  try {
    writeFileSync(path, `${blueprint}\n`, { flag: 'wx' });
  } catch (error) {
    const { code } = error as { code?: string };
    throw new BlueprintError(code === 'EEXIST' ? alreadyThere(path) : `Cannot write the file ${path} (${code}).`);
  }
}
