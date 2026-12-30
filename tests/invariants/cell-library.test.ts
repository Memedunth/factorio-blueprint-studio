import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  analyzeCell, BlueprintCodec, cellLibrary, CellRowStamp, createStampValidation, renderGridToAscii
} from '@fbs/engine';
import type { CellDefinition } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { probeBlock } from '../../tools/cell-synth/src/probe.js';
import type { CellClass } from '../../tools/cell-synth/src/synth.js';
import { cellProbes } from '../../tools/ingame-verify/src/scenarios.js';

/**
 * Cell library. Every cell passes the same cheap check as in the enumeration, against the current catalog: if the facts
 * it was found on have changed, the test fails. On the probe block: the full `ValidationPipeline`, codec round-trip,
 * ASCII and the same area as recorded in the library.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const classes = JSON.parse(readFileSync(new URL('../../tools/cell-synth/classes.json', import.meta.url), 'utf8')) as CellClass[];

/** ASCII of the probe block. If it changed, review the layout and rerun `npm run cells:synth -- --write`. */
const expectedAscii: Record<string, string> = {
  'ac-red-am3-b4': [
    'v..>>>v>>>>>v.>>>>>>>>>>>>>>>>>>>>>v',
    'SS.^..v.....>>>>>>>>>>>>>>>>>......v',
    'v>>^>>v>>P>>^ILPIL.ILPIL.ILPIL...P.v',
    'v..^..v......AAAAAAAAAAAAAAAAAA....v',
    'v..^..v......AAAAAAAAAAAAAAAAAA....v',
    'v..^..v......AAAAAAAAAAAAAAAAAA....>',
    'v..^..SSP....IP.I..IP.I..IP.I...P..^',
    'v..^..v>>>>>>>>>>>>>>>>>>>>>>......^',
    'v..^..v.BBBBBBBBBBBBBBBBBBBBBBBBBBB^',
    'v..^..v.BBBBBBBBBBBBBBBBBBBBBBBBBBB^',
    'v..^..v.BBBBBBBBBBBBBBBBBBBBBBBBBBB^',
    'v..^>>v>>>>>v.>>>>>>>>>>>>>>>>>>>>>^',
    'v..SS.v.....>>>>>>>>>>>>>>..........',
    '>>>^>>v>>P>>^ILPIL.ILPIL.ILP........',
    '...^..v......AAAAAAAAAAAAAAA........',
    '...^..v......AAAAAAAAAAAAAAA........',
    '...^..v......AAAAAAAAAAAAAAA........',
    '...^..v.P....IP.I..IP.I..IP.........',
    '...^..>>>>>>>>>>>>>>>>>>>>..........',
    '...^....BBBBBBBBBBBBBBBBBBBBBBBB....',
    '...^....BBBBBBBBBBBBBBBBBBBBBBBB....',
    '...^....BBBBBBBBBBBBBBBBBBBBBBBB....'
  ].join('\n'),
  'chem-pack-yellow-am2': [
    '<<<<<<<<<<<<<<<<<<<<<<....',
    'iP.i..iP.i..iP.i..iP.i....',
    'AAAAAAAAAAAAAAAAAAAAAAAA..',
    'AAAAAAAAAAAAAAAAAAAAAAAA..',
    'AAAAAAAAAAAAAAAAAAAAAAAA..',
    'iLPiL.iLPiL.iLPiL.iLPiL...',
    '>>>>>>>>>>>>>>>>>>>>>>>.v<',
    '<<<<<<<<<<<<<<<<<<<<<<<<<.',
    'iL.iL.iL.iL.iL.iL.iL.iL.^<',
    'AAAAAAAAAAAAAAAAAAAAAAAA..',
    'AAAAAAAAAAAAAAAAAAAAAAAA..',
    'AAAAAAAAAAAAAAAAAAAAAAAA..',
    'iP.i..iP.i..iP.i..iP.i....',
    '<<<<<<<<<<<<<<<<<<<<<<....'
  ].join('\n'),
  'plastic-yellow-chem': [
    'ooooooooooooooooo.v',
    '↓CCCPCCC.CCCPCCC..v',
    '.CCC.CCC.CCC.CCC..v',
    '.CCC.CCC.CCC.CCC..v',
    '.iLL.iLL.iLL.iLL.SS',
    '.<<<<<<<<<<<<<<<<<v',
    '<<<<<<<<<<<<<<<<.SS',
    '.<<<<<<<<<<<<<<<<<v',
    '.iLLPiLL.iLLPiLL..v',
    '.CCC.CCC.CCC.CCC..v',
    '.CCC.CCC.CCC.CCC..v',
    '↑CCC.CCC.CCC.CCC..v',
    'ooooooooooooooooo.v',
    'ooooooooooooooooo.v',
    '↓CCCPCCC.CCCPCCC..v',
    '.CCC.CCC.CCC.CCC..v',
    '.CCC.CCC.CCC.CCC..v',
    '.iLL.iLL.iLL.iLL.SS',
    '.<<<<<<<<<<<<<<<<<v',
    '<<<<<<<<<<<<<<<<..v',
    '.<<<<<<<<<<<<<<<<<<',
    '.iLLPiLL.iLLPiLL...',
    '.CCC.CCC.CCC.CCC...',
    '.CCC.CCC.CCC.CCC...',
    '↑CCC.CCC.CCC.CCC...',
    'ooooooooooooooooo..'
  ].join('\n')
};

/** A catalog where belts carry one item/s more: the cell facts no longer hold. */
function withFasterBelts(base: IGameDataCatalog): IGameDataCatalog {
  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === 'getBeltThroughput') return (tier: Parameters<IGameDataCatalog['getBeltThroughput']>[0]) => target.getBeltThroughput(tier) + 1;
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

function shape(entities: SpatialBlueprintIR['entities']) {
  const minX = Math.min(...entities.map(({ tx }) => tx));
  const minY = Math.min(...entities.map(({ ty }) => ty));
  return entities.map(({ prototypeId, tx, ty, dir }) => `${prototypeId}@${tx - minX},${ty - minY}:${dir}`).sort();
}

describe('cell library', () => {
  it('has a cell for every probe class from classes.json', () => {
    expect(cellLibrary.cells.map(({ id }) => id).sort()).toEqual(classes.map(({ id }) => id).sort());
  });

  it('the probe stand scenarios have the same requests as the enumeration classes', () => {
    expect(cellProbes.map(({ cellClass }) => cellClass).sort()).toEqual(classes.map(({ id }) => id).sort());
    for (const probe of cellProbes) {
      const spec = classes.find(({ id }) => id === probe.cellClass)!;
      expect(probe.intent).toEqual(spec.intent);
      expect(probe.block).toBe(spec.product);
    }
  });

  for (const cell of cellLibrary.cells as CellDefinition[]) {
    describe(cell.id, () => {
      it('passes the cheap enumeration check against the current catalog', () => {
        const analysis = analyzeCell(cell, catalog);
        expect(analysis.issues).toEqual([]);
        expect(analysis.maxMachinesPerRow).toBeGreaterThanOrEqual(1);
      });

      it('fails if the catalog facts have changed', () => {
        const codes = analyzeCell(cell, withFasterBelts(catalog)).issues.map(({ code }) => code);
        expect(codes).toContain('CELL_FACTS_CHANGED');
      });

      it('records the enumeration entry and the lane ports', () => {
        expect(cell.search.nodes).toBeGreaterThan(0);
        expect(cell.search.bestBoundTilesPerMachine).toBeLessThanOrEqual(cell.objective.tilesPerMachine + 1e-9);
        if (cell.search.complete) expect(cell.search.bestBoundTilesPerMachine).toBeCloseTo(cell.objective.tilesPerMachine, 9);
        expect(cell.ports.filter(({ direction }) => direction === 'in').map(({ slot }) => slot).sort())
          .toEqual(expect.arrayContaining(Array.from({ length: cell.signature.solidInputs }, (_, index) => `in${index}`)));
        expect(cell.ports.some(({ direction }) => direction === 'out')).toBe(true);
      });

      it('on the probe block: 0 validator errors, codec round-trip, ASCII and the area from the library', async () => {
        const spec = classes.find(({ id }) => id === cell.id)!;
        const block = await probeBlock(catalog, spec.intent, spec.product);
        const stamp = new CellRowStamp({ schema: 1, catalogVersion: catalog.version, cells: [cell] });
        const ctx = { catalog, intent: spec.intent };
        expect(stamp.score(block, ctx)).toBeGreaterThan(0);
        const spatial = { ...stamp.build(block, ctx), production: block.nodes };
        const ascii = renderGridToAscii(spatial, catalog);
        expect(ascii).toBe(expectedAscii[cell.id]);
        expect(createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
        expect(spatial.width * spatial.height).toBe(cell.objective.area);
        const decoded = codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog);
        expect(shape(decoded.entities)).toEqual(shape(spatial.entities));
        // Byte-for-byte the same block on a repeated build.
        expect(codec.encode(stamp.build(block, ctx), catalog)).toBe(codec.encode(spatial, catalog));
      });
    });
  }
});
