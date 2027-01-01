import { readRichText } from '@fbs/engine';
import { describe, expect, it } from 'vitest';
import { analysisLines, titleOf } from '../../packages/cli/src/report';
import type { BlueprintAnalysis } from '../../packages/cli/src/index';

const read = (text: string) => readRichText(text, (thing, id) => `${thing}:${id}`.replace(/^item:|^quality:/, ''));

describe('rich text in the name of a blueprint', () => {
  it.each([
    ['[item=iron-plate]', 'iron-plate'],
    ['[fluid=water] pump', 'fluid:water pump'],
    ['[recipe=iron-gear-wheel]', 'recipe:iron-gear-wheel'],
    ['[entity=lab]', 'entity:lab'],
    ['[virtual-signal=signal-red] stop', 'virtual-signal:signal-red stop'],
    ['[planet=nauvis] start', 'planet:nauvis start'],
    ['[img=item/iron-plate]', 'iron-plate'],
    ['[img=item.iron-plate]', 'iron-plate'],
    ['[img=virtual-signal/signal-red]', 'virtual-signal:signal-red'],
    ['[item=iron-plate,quality=rare]', 'iron-plate (rare)'],
    ['[item=iron-plate,quality=normal]', 'iron-plate'],
    ['[color=red]Hot[/color] [font=default-bold]steel[/font]', 'Hot steel'],
    ['[color=1,0.5,0]Hot[.color]', 'Hot'],
    ['[color=red][item=steel-plate][/color]', 'steel-plate']
  ])('%s', (text, expected) => expect(read(text)).toBe(expected));

  it('parts a name from the words and icons it touches', () => {
    expect(read('Mall[item=pipe]x2')).toBe('Mall pipe x2');
    expect(read('[item=iron-ore][item=iron-plate]')).toBe('iron-ore, iron-plate');
    expect(read('[item=iron-ore] [item=iron-plate] (fast)')).toBe('iron-ore, iron-plate (fast)');
    expect(read('([item=pipe])')).toBe('(pipe)');
  });

  it('reads words that are written with signals of letters', () => {
    expect(read([...'MALL2'].map((char) => `[virtual-signal=signal-${char}]`).join(''))).toBe('MALL2');
  });

  it.each([
    'Plain name', '[gps=1,2]', '[item=]', '[item=iron plate]', '[item=iron-plate', 'item=iron-plate]', '[item=iron-plate,colour=red]', '[item=a,quality=b,c]', '[img=iron-plate]',
    '[img=utility/add]', '[constructor=x]', '[item=<b>]', '[]', '[1] first', '[color]', '[item=iron-pl…'
  ])('leaves %s as it is written', (text) => expect(read(text)).toBe(text));

  it('finds a tag after a bracket that opens nothing', () => {
    expect(read('[old [item=pipe]')).toBe('[old pipe');
  });

  it('leaves nothing of a name that has only colours', () => {
    expect(read('[color=red] [/color]')).toBe('');
  });

  it('does not read the names it puts in', () => {
    expect(readRichText('[item=pipe]', () => '[item=lab]')).toBe('[item=lab]');
  });

  it('takes a hostile name in one pass', () => {
    const size = 300_000;
    const started = performance.now();
    for (const text of ['['.repeat(size), '[item='.repeat(size / 6), `[${'a'.repeat(size)}`, `[item=${'-'.repeat(size)}=]`, '[item=a]'.repeat(size / 8), `[color=${'='.repeat(size)}`, `${'a'.repeat(size)}[item=b]`]) read(text);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe('the title of a blueprint in a report of the command line', () => {
  it('has internal names of things, no control characters and a limit', () => {
    expect(titleOf('[color=red][item=iron-plate,quality=rare][/color]\u001b[2J smelter')).toBe('iron-plate (rare) [2J smelter');
    expect(titleOf('[color=red][/color]')).toBe('Blueprint');
    expect(titleOf('[item=pipe]'.repeat(200))).toMatch(/^pipe, pipe.{190}…$/);
    const analysis = { label: '[item=pipe] line', page: 1, pages: 1, width: 1, height: 1, entities: 1, needs: [], bottlenecks: [], machines: [], inputs: [], outputs: [], totals: [], products: [],
      power: { needsMW: 0, givesMW: 0 }, doubts: [], calculated: true } as unknown as BlueprintAnalysis;
    expect(analysisLines(analysis)[0]).toBe('pipe line: 1 x 1 tiles, 1 entities');
  });
});
