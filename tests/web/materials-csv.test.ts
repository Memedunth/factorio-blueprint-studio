import { describe, expect, it } from 'vitest';
import { itemName } from '../../apps/web/src/i18n/translate';
import { materialsCsv } from '../../apps/web/src/reports/materialsCsv';

const list = {
  buildings: [{ itemId: 'transport-belt', count: 12_345 }], modules: [], unplaceable: [{ itemId: 'x', count: 1 }]
};
const cost = {
  raw: [{ itemId: 'iron-ore', amount: 1234.56789, isFluid: false }, { itemId: 'water', amount: 100, isFluid: true }],
  intermediates: [{ itemId: 'transport-belt', amount: 0.1 + 0.2, isFluid: false }], unresolved: []
};

describe('materials as CSV', () => {
  it('has ids, names, amounts and the list of each row', () => {
    expect(materialsCsv(list, cost, (id) => itemName('en', id))).toBe([
      '\uFEFFitem_id,name,amount,list', 'transport-belt,Transport belt,12345,buildings', 'iron-ore,Iron ore,1234.568,raw', 'water,Water,100,raw',
      'transport-belt,Transport belt,0.3,intermediates', 'x,X,1,unplaceable', ''
    ].join('\r\n'));
  });

  it('differs between languages only in the names', () => {
    const withoutNames = (locale: string) => materialsCsv(list, cost, (id) => itemName(locale, id)).split('\r\n').map((row) => row.split(',').filter((_, index) => index !== 1));
    expect(withoutNames('uk')).toEqual(withoutNames('en'));
  });

  it('quotes special characters and does not let a name become a formula', () => {
    const named = (name: string) => materialsCsv({ buildings: [{ itemId: 'a', count: 1 }], modules: [], unplaceable: [] }, { raw: [], intermediates: [], unresolved: [] }, () => name)
      .split('\r\n').slice(1).join('\r\n');
    expect(named('Belt, "fast"')).toBe('a,"Belt, ""fast""",1,buildings\r\n');
    expect(named('two\nlines')).toBe('a,"two\nlines",1,buildings\r\n');
    for (const start of ['=', '+', '-', '@']) expect(named(`${start}1`)).toBe(`a,'${start}1,1,buildings\r\n`);
    expect(named('\t1')).toBe('a,"\'\t1",1,buildings\r\n');
    // Where a semicolon separates the columns, the second part would be a cell of its own.
    expect(named('x;=1+1;y')).toBe('a,"x;=1+1;y",1,buildings\r\n');
    expect(named('=HYPERLINK("x")')).toBe(`a,"'=HYPERLINK(""x"")",1,buildings\r\n`);
  });
});
