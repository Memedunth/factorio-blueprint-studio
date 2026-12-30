import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlueprintCodec, buildRailGraph, composeRailBlueprints, type WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, SignalDirection } from '@fbs/ir';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario, type RunOutcome } from './factorio.js';
import { toLua } from './job.js';

/** Shared part of stands with their own Lua scenario; its in-game counterpart is `lua/stand.lua`. */

export const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface StandRun {
  /** Folder in `.work`; two simultaneous launches must have different ones. */
  name: string;
  /** Scenario file in `lua/`. */
  lua: string;
  /** Job: in the game this is `require("job")`. The stand adds the `outputFile` field itself. */
  job: Record<string, unknown>;
  maxTicks: number;
  timeoutMs: number;
  /** Built-in game mods; default only `base`. */
  mods?: readonly string[];
}

/** Runs a scenario in the game and returns its result. A Lua error or a game without a result is an exception. */
export async function runStand<T>({ name, lua, job, maxTicks, timeoutMs, mods = ['base'] }: StandRun): Promise<{ raw: T; outcome: RunOutcome }> {
  const install = locateFactorio();
  const files = prepareWorkDir(
    path.join(TOOL_DIR, '.work', name), install, path.join(TOOL_DIR, 'lua', lua),
    `return ${toLua({ ...job, outputFile: RESULT_FILE })}\n`, mods
  );
  const outcome = await runTestScenario(install, files, maxTicks, timeoutMs);
  if (!existsSync(files.resultFile)) {
    throw new Error(`${name}: Factorio wrote no result (exit=${outcome.exitCode}, timedOut=${outcome.timedOut})\n${outcome.logTail}`);
  }
  const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as T & { fatal?: string; message?: string };
  if (raw.fatal) throw new Error(`${name}: ${raw.fatal} ${raw.message ?? ''}`);
  return { raw, outcome };
}

/** An empty Lua table arrives as {}. */
export const luaList = <T>(values: T[]): T[] => (Array.isArray(values) ? values : []);

/** Blueprint for `stand.import`. */
export interface StandBlueprint {
  exportString: string;
  width: number;
  height: number;
  expectedCount: number;
}

export const standBlueprint = (bp: WiredBlueprint, catalog: IGameDataCatalog): StandBlueprint => ({
  exportString: new BlueprintCodec().encode(bp, catalog), width: bp.width, height: bp.height,
  expectedCount: bp.entities.length + (bp.rails?.length ?? 0)
});

/** What happened to the blueprint after `stand.import`. */
export interface StandImport { id: string; expected: number; planned: number; ghosts: number; placed: number; networks: number }

/** Import losses and a split electric network: an empty list means all is well. */
export function importProblems({ id, expected, planned, ghosts, placed, networks }: StandImport): string[] {
  return [
    ...(planned === expected && ghosts === expected && placed === expected ? [] : [`${id}: ${planned}/${ghosts}/${placed} of ${expected} entities`]),
    ...(networks === 1 ? [] : [`${id}: ${networks} electric networks`])
  ];
}

export function requireValid(id: string, issues: ReadonlyArray<{ code: string; message: string }>): void {
  if (issues.length) throw new Error(`${id}: ${issues.map(({ code, message }) => `[${code}] ${message}`).join('; ')}`);
}

/** Track link: blueprint, train direction on entry and exit. */
export type RailLink = readonly [blueprint: WiredBlueprint, from: SignalDirection, to: SignalDirection];

/**
 * Chains links one after another by their free ends and returns each one's position. With `closed` the end of the last
 * must coincide with the start of the first.
 */
export function chainRails(catalog: IGameDataCatalog, links: readonly RailLink[], closed: boolean) {
  let at: { x2: number; y2: number } | undefined;
  let start: typeof at;
  const parts = links.map(([blueprint, from, to]) => {
    const ends = buildRailGraph(blueprint.rails ?? [], catalog).openEnds.map(({ end }) => end);
    const tail = ends.find(({ dir16 }) => dir16 === (from + 8) % 16);
    const head = ends.find(({ dir16 }) => dir16 === to);
    if (!tail || !head) throw new Error(`No open ends in ${blueprint.id}`);
    at ??= tail;
    start ??= tail;
    const dx = (at.x2 - tail.x2) / 2;
    const dy = (at.y2 - tail.y2) / 2;
    at = { x2: head.x2 + dx * 2, y2: head.y2 + dy * 2 };
    return { blueprint, dx, dy };
  });
  if (closed && (at!.x2 !== start!.x2 || at!.y2 !== start!.y2)) throw new Error('The loop does not close');
  return parts;
}

export const composeRailLoop = (catalog: IGameDataCatalog, links: readonly RailLink[], id: string, label: string): WiredBlueprint =>
  composeRailBlueprints(chainRails(catalog, links, true), catalog, { id, label });
