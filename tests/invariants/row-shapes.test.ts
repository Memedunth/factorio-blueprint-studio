import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { rowEntries, rowLibrary, rowShapes } from '@fbs/engine';
import { runShapes } from '../../tools/row-composer/src/shapes';

describe('other workshop shapes (`npm run rows:shapes`)', () => {
  it('the file matches what the generator gives: every shape is composed and passes the validator', async () => {
    const { ok, text } = await runShapes(new VanillaCatalog(), true, []);
    expect(ok, text).toBe(true);
  }, 120_000);

  it('the shapes belong to recorded workshops, and extra records do not repeat the library', () => {
    const homes = new Set([...rowLibrary.entries, ...rowEntries].flatMap(({ id, partition }) => partition?.workshops.map((workshop) => `${id}--${workshop.id}`) ?? [id]));
    expect(Object.keys(rowShapes).filter((home) => !homes.has(home))).toEqual([]);
    expect(rowEntries.filter(({ id }) => rowLibrary.entries.some((entry) => entry.id === id))).toEqual([]);
  });
});
