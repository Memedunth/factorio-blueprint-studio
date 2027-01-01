import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCENARIO_NAME = 'fbs-ingame-verify';
export const RESULT_FILE = `${SCENARIO_NAME}/result.json`;
/** Shared scenario module: `require("stand")`. */
const sharedLua = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lua', 'stand.lua');
const STEAM_APP_ID = '427520';
/** The game's built-in mods. For `vanilla-2.0` only base remains. */
const BUILTIN_MODS = ['base', 'elevated-rails', 'quality', 'recycler', 'space-age'] as const;

export class FactorioNotFoundError extends Error {}

export interface FactorioInstall {
  executable: string;
  dataDir: string;
  version: string;
  hasSpaceAge: boolean;
}

function executableIn(root: string): string {
  return path.join(root, 'bin', 'x64', process.platform === 'win32' ? 'factorio.exe' : 'factorio');
}

/** Steam installation folder: Windows keeps it in the uninstaller's registry. */
function steamInstallRoot(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  for (const hive of ['HKLM\\SOFTWARE\\Microsoft', 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft']) {
    try {
      const out = execFileSync(
        'reg',
        ['query', `${hive}\\Windows\\CurrentVersion\\Uninstall\\Steam App ${STEAM_APP_ID}`, '/v', 'InstallLocation'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const match = /InstallLocation\s+REG_SZ\s+(.+)/.exec(out);
      if (match) return match[1]!.trim();
    } catch {
      // No key: the game was not installed through Steam.
    }
  }
  return undefined;
}

function candidateRoots(): string[] {
  const home = homedir();
  if (process.platform === 'win32') {
    return [
      steamInstallRoot(),
      'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Factorio',
      'C:\\Program Files\\Steam\\steamapps\\common\\Factorio',
      'C:\\Program Files\\Factorio'
    ].filter((root): root is string => !!root);
  }
  if (process.platform === 'darwin') {
    return [
      path.join(home, 'Library/Application Support/Steam/steamapps/common/Factorio/factorio.app/Contents'),
      '/Applications/factorio.app/Contents'
    ];
  }
  return [
    path.join(home, '.steam/steam/steamapps/common/Factorio'),
    path.join(home, '.local/share/Steam/steamapps/common/Factorio'),
    path.join(home, 'factorio'),
    '/opt/factorio',
    // The free server that `npm run verify:get-server` downloads.
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.server', 'factorio')
  ];
}

/**
 * Finds the game. `FACTORIO_PATH` may point to the binary or to the installation folder
 * and takes priority over auto-search.
 */
export function locateFactorio(env: NodeJS.ProcessEnv = process.env): FactorioInstall {
  const explicit = env.FACTORIO_PATH?.trim();
  const executables = explicit
    ? [existsSync(explicit) && statSync(explicit).isDirectory() ? executableIn(explicit) : explicit]
    : candidateRoots().map(executableIn);
  const executable = executables.find((candidate) => existsSync(candidate));
  if (!executable) {
    throw new FactorioNotFoundError(explicit
      ? `FACTORIO_PATH points to "${explicit}", but there is no game binary there`
      : 'Factorio not found. Set FACTORIO_PATH: path to factorio.exe or to the game installation folder. On Linux '
        + '`npm run verify:get-server` downloads the free headless server, which is enough');
  }
  // bin/x64/factorio -> installation root -> data
  const dataDir = path.resolve(path.dirname(executable), '..', '..', 'data');
  const infoFile = path.join(dataDir, 'base', 'info.json');
  if (!existsSync(infoFile)) throw new FactorioNotFoundError(`Next to "${executable}" there is no data/base/info.json`);
  const { version } = JSON.parse(readFileSync(infoFile, 'utf8')) as { version: string };
  return { executable, dataDir, version, hasSpaceAge: existsSync(path.join(dataDir, 'space-age', 'info.json')) };
}

export interface RunFiles {
  workDir: string;
  resultFile: string;
  logFile: string;
}

/**
 * Prepares an isolated game data folder. Its own config.ini moves `write-data` here,
 * so the user's saves, mods and settings are neither read nor changed.
 */
export function prepareWorkDir(
  workDir: string,
  install: FactorioInstall,
  controlLua: string,
  jobLua: string,
  enabledMods: readonly string[],
  /** Folders of the stand's own mods to add to the built-in ones (linked modules). */
  standMods: readonly string[] = []
): RunFiles {
  rmSync(workDir, { recursive: true, force: true });
  const scenarioDir = path.join(workDir, 'scenarios', SCENARIO_NAME);
  for (const dir of [path.join(workDir, 'config'), path.join(workDir, 'mods'), scenarioDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(workDir, 'config', 'config.ini'), [
    '; version=13',
    '[path]',
    `read-data=${install.dataDir}`,
    `write-data=${workDir}`,
    '[other]',
    'check-updates=false',
    // By default a game update is split over all CPU threads, and under full load a tick waits for the slowest one.
    // A batch of 80 blocks ran a third faster on two threads; the thread count does not affect the result.
    'update-runner-threads-count=2',
    ''
  ].join('\n'));
  const mods: Array<{ name: string; enabled: boolean }> = BUILTIN_MODS.map((name) => ({ name, enabled: enabledMods.includes(name) }));
  for (const source of standMods) {
    const { name } = JSON.parse(readFileSync(path.join(source, 'info.json'), 'utf8')) as { name: string };
    mkdirSync(path.join(workDir, 'mods', name));
    for (const file of ['info.json', 'data.lua']) copyFileSync(path.join(source, file), path.join(workDir, 'mods', name, file));
    mods.push({ name, enabled: true });
  }
  writeFileSync(path.join(workDir, 'mods', 'mod-list.json'), JSON.stringify({ mods }, null, 2));
  copyFileSync(controlLua, path.join(scenarioDir, 'control.lua'));
  copyFileSync(sharedLua, path.join(scenarioDir, 'stand.lua'));
  writeFileSync(path.join(scenarioDir, 'job.lua'), jobLua);
  return {
    workDir,
    resultFile: path.join(workDir, 'script-output', ...RESULT_FILE.split('/')),
    logFile: path.join(workDir, 'factorio-stdout.log')
  };
}

const serverBuilds = new Map<string, boolean>();

/** The free headless server from factorio.com runs the same scenarios as the full game: `--version` says `(build …, headless)`. */
function isServerBuild(executable: string): boolean {
  let server = serverBuilds.get(executable);
  if (server === undefined) {
    server = process.platform === 'linux' && /^Version:.*\bheadless\b/m.test(execFileSync(executable, ['--version'], { encoding: 'utf8' }));
    serverBuilds.set(executable, server);
  }
  return server;
}

export interface RunOutcome {
  exitCode: number | null;
  timedOut: boolean;
  wallMs: number;
  logTail: string;
}

/** Runs a scenario in headless test mode. The game exits by itself after `script.finish_test`. */
export function runTestScenario(
  install: FactorioInstall,
  files: RunFiles,
  maxTicks: number,
  timeoutMs: number
): Promise<RunOutcome> {
  const args = [
    '--config', path.join(files.workDir, 'config', 'config.ini'),
    '--mod-directory', path.join(files.workDir, 'mods'),
    '--test-scenario', SCENARIO_NAME,
    '--test-ticks', String(maxTicks),
    // The free server build has no sound and ends with an error at the option.
    ...(isServerBuild(install.executable) ? [] : ['--disable-audio']),
    '--no-log-rotation'
  ];
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const log = createWriteStream(files.logFile);
    let tail = '';
    let timedOut = false;
    const child = spawn(install.executable, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const keep = (chunk: Buffer) => {
      log.write(chunk);
      tail = (tail + chunk.toString('utf8')).slice(-4000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      log.end();
      reject(error);
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      log.end(() => resolve({ exitCode, timedOut, wallMs: performance.now() - started, logTail: tail }));
    });
  });
}

/** Mods for the game version of the `ProductionIntent`. Space Age brings the other built-in mods with it. */
export function modsForGameVersion(gameVersion: 'vanilla-2.0' | 'space-age'): readonly string[] {
  return gameVersion === 'space-age' ? BUILTIN_MODS : ['base'];
}
