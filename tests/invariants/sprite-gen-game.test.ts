import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { locateGameData } from '../../tools/sprite-gen/src/game';

/** Where `sprites:gen` and `names:gen` look for the game. The folders are empty shells, so the test needs no game. */
describe('the game for the sprite and name generators', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'fbs-game-'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const install = (...at: string[]) => {
    const folder = path.join(root, ...at);
    const binary = path.join(folder, 'bin', 'x64', process.platform === 'win32' ? 'factorio.exe' : 'factorio');
    for (const dir of [path.dirname(binary), path.join(folder, 'data', 'base')]) mkdirSync(dir, { recursive: true });
    writeFileSync(binary, '');
    writeFileSync(path.join(folder, 'data', 'base', 'info.json'), '{"version":"2.1.28"}');
    return { folder, binary, data: path.join(folder, 'data') };
  };

  it('takes --game before FACTORIO_PATH, as a folder or as the binary', () => {
    const [first, second] = [install('first'), install('second')];
    expect(locateGameData(first.folder, { FACTORIO_PATH: second.folder })).toBe(first.data);
    expect(locateGameData(undefined, { FACTORIO_PATH: second.folder })).toBe(second.data);
    expect(locateGameData(undefined, { FACTORIO_PATH: second.binary })).toBe(second.data);
  });

  it('needs only the data of a named folder', () => {
    const { folder, data } = install('copied');
    rmSync(path.join(folder, 'bin'), { recursive: true });
    expect(locateGameData(folder, {})).toBe(data);
  });

  it.runIf(process.platform === 'linux')('finds the game of Steam by itself', () => {
    vi.stubEnv('HOME', root);
    const { data } = install('.local', 'share', 'Steam', 'steamapps', 'common', 'Factorio');
    expect(locateGameData(undefined, {})).toBe(data);
  });

  it('says where it looked and what to do', () => {
    const nowhere = path.join(root, 'nowhere');
    expect(() => locateGameData(nowhere, {})).toThrow(`There is no Factorio in "${nowhere}" (--game)`);
    expect(() => locateGameData(undefined, { FACTORIO_PATH: nowhere })).toThrow('(FACTORIO_PATH)');
  });
});
