import { expect, it } from 'vitest';
import { createEngineRunner } from '../../apps/web/src/generation/runEngine';
import { LayoutFallbackGenerator } from '../../apps/web/src/generation/layoutFallback';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { issueText } from '../../apps/web/src/reports/issueText';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';

const runner = createEngineRunner();
const site = new LayoutFallbackGenerator({ generate: (intent) => runner(intent) });

it('the site gives a base-game request too large for one factory as a book of equal factories and says so', async () => {
  const result = await site.generate({ layoutMode: 'main-bus', targets: [{ itemId: 'speed-module-3', ratePerSecond: 2 }], options: OPTION_SETS.red });
  if (result.kind !== 'success') throw new Error(result.code);
  const { blocks, mode } = result.artifact;
  expect(result.fallback).toBeUndefined();
  expect(mode).toBe('blueprint-book');
  expect(blocks.flatMap(({ spatial }) => spatial.outputs).filter(({ itemId }) => itemId === 'speed-module-3')
    .reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(2, 6);
  expect(result.trace.issues.map(({ code }) => code)).toEqual(['FACTORY_SPLIT']);
  const issue = result.trace.issues[0]!;
  expect(issueText(issue, createTranslator('en')))
    .toBe(`This request does not fit one factory: the book holds ${blocks.length} equal factories that give the requested rate together. Place all of them.`);
  expect(issueText(issue, createTranslator('uk')))
    .toBe(`Запит не вміщується в один завод: у книзі однакові заводи, ${blocks.length} шт., які разом дають потрібну швидкість. Поставте їх усі.`);
}, 120_000);

it('rows above their rated capacity still give one factory before any split', async () => {
  const result = await runner({ layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 45 }], options: OPTION_SETS.red });
  if (result.kind !== 'success') throw new Error(result.code);
  expect(result.artifact.mode).toBe('compact-factory');
  expect(result.artifact.blocks).toHaveLength(1);
  expect(result.trace.issues.map(({ code }) => code)).toContain('ROWS_OVER_CAPACITY');
}, 120_000);
