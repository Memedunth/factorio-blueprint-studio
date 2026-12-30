import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VanillaCatalog } from '@fbs/data';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario } from '../ingame-verify/src/factorio.js';
import { toLua } from '../ingame-verify/src/job.js';

/**
 * `npm run fixtures:gen:fluid-wagon`: where a pump must stand to reach a stationary fluid wagon, how many pumps work at
 * once and how fast. Everything is described for a track heading east: `along` is the offset of the pump center from the
 * wagon center along the motion, `gap` the free tiles between pump and rail, `turns` quarter turns of the whole stand
 * clockwise.
 */
type Mode = 'load' | 'unload';
interface Pump { x: number; y: number; dir: number }
interface Rig { turns: number; mode: Mode; shift: number; level: number; pumps: Pump[]; curve?: boolean }
interface RigResult { poseError: number; targets: number[]; started?: number; finished?: number; curve: number[] | Record<string, never> }

const TURNS = [0, 1, 2, 3];
const MODES: Mode[] = ['load', 'unload'];
const SIDES = { left: -1, right: 1 } as const;
const ALONG = Array.from({ length: 12 }, (_, index) => index - 5.5);
/** Places directly over the wagon itself: all triples are chosen from them. */
const OVER_WAGON = ALONG.filter((along) => Math.abs(along) < 3);
const CURVE_STEP = 60;
const TICKS = 2700;

const catalog = new VanillaCatalog();
const capacity = catalog.getRailway('fluid-wagon')!.rollingStock!.fluidCapacity!;

/** A pump flush against the rail (`gap` 0) has its center 2 tiles from the track axis; its nose faces where it pumps. */
function pump(along: number, side: -1 | 1, gap: number, mode: Mode): Pump {
  return { x: along, y: side * (2 + gap), dir: (mode === 'load') === (side < 0) ? 2 : 0 };
}

const rigs: Rig[] = [];
/** Adds a stand and returns a reader of its result. */
function add(rig: Rig): () => RigResult {
  const index = rigs.push(rig) - 1;
  return () => raw.rigs[index]!;
}
const flows = (mode: Mode) => ({ mode, level: mode === 'load' ? 1 : 0 });

const reach = MODES.flatMap((mode) => TURNS.flatMap((turns) => (['left', 'right'] as const).flatMap((side) => [0, 1, 2].map((gap) => ({
  mode, turns, side, gap,
  pumps: ALONG.map((along) => ({ along, read: add({ ...flows(mode), turns, shift: 0, pumps: [pump(along, SIDES[side], gap, mode)] }) }))
})))));
const shifted = TURNS.flatMap((turns) => [0.25, 0.5, 0.75, 1].map((shift) => ({
  turns, shift,
  pumps: ALONG.map((along) => ({ along, read: add({ ...flows('load'), turns, shift, pumps: [pump(along, -1, 0, 'load')] }) }))
})));
const triples = MODES.flatMap((mode) => TURNS.map((turns) => ({
  mode, turns,
  sets: OVER_WAGON.flatMap((a, i) => OVER_WAGON.slice(i + 1).flatMap((b, j) => OVER_WAGON.slice(i + j + 2).map((c) => ({
    along: [a, b, c],
    read: add({ ...flows(mode), turns, shift: 0, pumps: [a, b, c].map((along) => pump(along, -1, 0, mode)) })
  }))))
})));
const banks: Record<string, Array<[number, -1 | 1]>> = {
  one: [[0.5, -1]],
  oneRow: OVER_WAGON.map((along) => [along, -1]),
  bothRows: OVER_WAGON.flatMap((along): Array<[number, -1 | 1]> => [[along, -1], [along, 1]])
};
const rates = MODES.flatMap((mode) => Object.entries(banks).map(([bank, places]) => ({
  mode, pumps: places.length, bank,
  read: add({ ...flows(mode), turns: 0, shift: 0, pumps: places.map(([along, side]) => pump(along, side, 0, mode)) })
})));
const levels = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.5, 1].map((level) => ({
  level, read: add({ mode: 'load', level, turns: 0, shift: 0, curve: true, pumps: [pump(0.5, -1, 0, 'load')] })
}));

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(toolDir, '../../tests/fixtures/fluid-wagon.json');
const install = locateFactorio();
const files = prepareWorkDir(
  path.join(toolDir, '.work', 'fluid-wagon'), install, path.join(toolDir, 'lua', 'fluidWagon.lua'),
  `return ${toLua({
    outputFile: RESULT_FILE, capacity, curveStep: CURVE_STEP, ticks: TICKS,
    rigs: rigs.map((rig) => ({ ...rig, curve: rig.curve ?? false }))
  })}\n`, ['base']
);
const outcome = await runTestScenario(install, files, TICKS + 60, 110_000);
if (!existsSync(files.resultFile)) throw new Error(`No result (exit ${outcome.exitCode}): ${outcome.logTail}`);
const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as {
  fatal?: string; factorioVersion: string; rigs: RigResult[];
  prototype: { wagonCapacity: number; pumpingSpeed: number; connectorSpeed: number; tankCapacity: number; valveMaxDistance: number };
};
if (raw.fatal) throw new Error(raw.fatal);
const poseError = Math.max(...raw.rigs.map((rig) => rig.poseError));
if (poseError > 0) throw new Error(`The game moved a wagon by ${poseError} tiles`);

const moved = (pumps: Array<{ along: number; read: () => RigResult }>) =>
  pumps.filter(({ read }) => read().started !== undefined).map(({ along }) => along);
const round = (value: number) => Number(value.toFixed(3));
/** Tick after placement at which fluid started flowing, and the duration of the pumping itself. */
const timing = ({ started, finished }: RigResult) => ({
  firstFluidTick: started, pumpingTicks: finished !== undefined && started !== undefined ? finished - started + 1 : undefined
});
const fastest = Math.min(...raw.rigs.map((rig) => timing(rig).pumpingTicks ?? Infinity));

const rows = (items: readonly unknown[]) => `[\n${items.map((item) => `  ${JSON.stringify(item)}`).join(',\n')}\n ]`;
writeFileSync(target, `{
 "factorioVersion": ${JSON.stringify(raw.factorioVersion)},
 "prototype": ${JSON.stringify(raw.prototype)},
 "reach": ${rows(reach.map(({ pumps, ...place }) => ({
    ...place, railTargets: Math.max(...pumps.map(({ read }) => read().targets[0] ?? 0)), along: moved(pumps)
  })))},
 "shiftedWagon": ${rows(shifted.map(({ pumps, ...place }) => ({ ...place, along: moved(pumps) })))},
 "allThreePump": ${rows(triples.map(({ sets, mode, turns }) => ({
    mode, turns, along: sets.filter(({ read }) => timing(read()).pumpingTicks === fastest).map(({ along }) => along)
  })))},
 "rates": ${rows(rates.map(({ read, ...bank }) => ({ ...bank, ...timing(read()) })))},
 "sourceLevels": ${rows(levels.map(({ level, read }) => {
    const { curve } = read();
    if (!Array.isArray(curve)) throw new Error('Missing curve');
    // The second segment starts when the pump has already emptied its own reserve.
    return { level, perTick: round((curve[9]! - curve[4]!) / (5 * CURVE_STEP)) };
  }))}
}
`);
console.log(`fluid-wagon: ${rigs.length} rigs, ${Math.round(outcome.wallMs)} ms`);
