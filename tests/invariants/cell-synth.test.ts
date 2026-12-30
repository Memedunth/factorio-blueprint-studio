import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { cellLibrary } from '@fbs/engine';
import { CENSUS_OPTION_SETS } from '../../tools/cell-synth/src/census.js';
import { renderLibrary } from '../../tools/cell-synth/src/emit.js';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios.js';
import { enumerateStacks } from '../../tools/cell-synth/src/search.js';
import { synthesizeClass, withCell } from '../../tools/cell-synth/src/synth.js';
import type { CellClass } from '../../tools/cell-synth/src/synth.js';

/**
 * Cell synthesis tool: on a small space two runs give a byte-for-byte identical library file.
 */
const catalog = new VanillaCatalog();
const classes = JSON.parse(readFileSync(new URL('../../tools/cell-synth/classes.json', import.meta.url), 'utf8')) as CellClass[];

describe('cell synthesis', () => {
  it('the signature census runs on the same option sets as the scoreboard catalog sweep', () => {
    expect(CENSUS_OPTION_SETS.yellow).toEqual(OPTION_SETS.yellow);
    expect(CENSUS_OPTION_SETS.red).toEqual(OPTION_SETS.red);
  });

  it('stacks are enumerated in the same order and without mirror copies', () => {
    const stacks = enumerateStacks(3, [1, 2]);
    expect(stacks.map(({ text }) => text)).toEqual(enumerateStacks(3, [1, 2]).map(({ text }) => text));
    const texts = new Set(stacks.map(({ text }) => text));
    for (const { text } of stacks) {
      const mirrored = [...text].reverse().join('');
      if (mirrored !== text) expect(texts.has(mirrored)).toBe(false);
    }
  });

  it('two runs on a small space give a byte-for-byte identical result and file', async () => {
    // Class 1 on a narrowed space; the previous cell from the library gives the initial bound.
    const spec = classes.find(({ id }) => id === 'chem-pack-yellow-am2')!;
    const previous = cellLibrary.cells.find(({ id }) => id === spec.id);
    const small = { machineRows: [2], gaps: [0], periods: [2], nodeLimit: 100_000, keep: 3 };
    const render = async () => {
      const result = await synthesizeClass(catalog, spec, small, previous);
      const library = result.cell ? renderLibrary(withCell({ schema: 1, catalogVersion: '', cells: [] }, result.cell, catalog.version)) : '';
      return JSON.stringify({ nodes: result.nodes, stages: result.stages, rejects: result.rejects, candidates: result.candidates, library });
    };
    const first = await render();
    expect(JSON.parse(first).nodes).toBe(100_000);
    expect(await render()).toBe(first);
  }, 120_000);
});
