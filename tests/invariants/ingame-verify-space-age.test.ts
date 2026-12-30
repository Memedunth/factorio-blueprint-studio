import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { modsForGameVersion } from '../../tools/ingame-verify/src/factorio.js';
import { standHash } from '../../tools/row-composer/src/ingame.js';

/**
 * The Space Age stand is added next to the default one without changing it: `control.lua`, `job.ts` and `report.ts`
 * are part of the row library's `standHash()`, so the Space Age mode wraps the scenario (`lua/planet.lua`) instead of
 * editing it.
 */
const lua = (file: string) => readFileSync(path.resolve(__dirname, '../../tools/ingame-verify/lua', file), 'utf8');

describe('in-game stand, Space Age mode', () => {
  it('leaves the default stand as it was', () => {
    expect(modsForGameVersion('vanilla-2.0')).toEqual(['base']);
    expect(standHash()).toBe('e089ea5fd00b');
  });

  it('enables the Space Age mods the game ships', () => {
    expect([...modsForGameVersion('space-age')].sort()).toEqual(['base', 'elevated-rails', 'quality', 'recycler', 'space-age']);
  });

  it('wraps the stand scenario and reads only the fields the runner writes', () => {
    const wrapper = lua('planet.lua');
    expect(wrapper).toContain('require("stand_control")');
    expect(wrapper).toContain('defines.events.on_surface_created');
    expect(wrapper).toContain('planet.associate_surface(surface)');
    const fields = [...new Set([...wrapper.matchAll(/planet_job\.(\w+)/g)].map(([, field]) => field))].sort();
    // `belt_stack_size`: the belt stacks the request was planned with; `seeds`: the machines' start of a catalyst loop (`catalystLoops.ts`); `reseed_until`: the last tick those
    // seeds are put in again, only when a scenario asks for it; `late_until`: the same for the
    // bacteria seeds that wait for the other ingredients, as the description asks; `properties`: a platform on a laboratory surface (`blocks.ts`); `trace_*`: the opt-in record of a start, for investigations.
    expect(fields).toEqual(['belt_stack_size', 'count_buffers', 'late_until', 'outputFile', 'planet', 'properties', 'reseed_until', 'seeds', 'trace_items', 'trace_until']);
    expect(wrapper).toContain('if planet_job.reseed_until then');
    expect(wrapper).toContain('if event.tick == 0 or event.tick > planet_job.reseed_until then return end');
    const runner = readFileSync(path.resolve(__dirname, '../../tools/ingame-verify/src/spaceAgeMeasure.ts'), 'utf8');
    expect(runner).toContain("copies: { 'stand_control.lua': 'control.lua' }");
    expect(runner).toContain('toLua({ planet: scenario.planet, outputFile: PLANET_FILE, ...(scenario.intent.options.beltStackSize && { belt_stack_size: scenario.intent.options.beltStackSize }), seeds: [...options.seeds ?? []], ...(options.reseedSec && { reseed_until: options.reseedSec * 60 }), ...(lateSeed && { late_until: LATE_SEED_SEC * 60 }), ...(options.traceSec && { trace_until: options.traceSec * 60, trace_items: [...options.traceItems ?? []] }) })');
    // Nothing is measured before twice the time of the last seed put in by hand.
    expect(runner).toContain('job.warmupTicks = Math.max(job.warmupTicks, Math.ceil(seededSec * 120 / TIMING.windowTicks) * TIMING.windowTicks);');
    const overflow = readFileSync(path.resolve(__dirname, '../../tools/ingame-verify/src/recyclerOverflow.ts'), 'utf8');
    expect(overflow).toContain("toLua({ planet: 'fulgora', outputFile: PLANET_FILE, count_buffers: true })");
  });

  it('switches off planet lightning only after Space Age defines the planets', () => {
    const info = JSON.parse(lua('neutral-mod/info.json')) as { dependencies: string[] };
    expect(info.dependencies).toContain('space-age');
    expect(lua('neutral-mod/data.lua')).toContain('planet.lightning_properties = nil');
  });
});
