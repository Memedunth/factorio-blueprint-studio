import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { formFromIntent } from '../../apps/web/src/form/factoryForm';
import { decodeFactoryHash, encodeFactoryHash } from '../../apps/web/src/share/factoryLink';
import { idToN, inflateZip } from '../../apps/web/src/share/factorioLab/compression';
import { factorioLabCommit, factorioLabMods } from '../../apps/web/src/share/factorioLab/factorioLabData';
import { unpackHashList } from '../../apps/web/src/share/factorioLab/hashList';
import { importFactorioLabLink } from '../../apps/web/src/share/factorioLabLink';
import type { FactorioLabImport } from '../../apps/web/src/share/factorioLabLink';
import { packHashList } from '../../tools/factoriolab-hash/src/pack';

/**
 * Links of the real format are taken from the FactorioLab tests (https://github.com/factoriolab/factoriolab, MIT),
 * at commit `factorioLabCommit`:
 * - `src/app/id/id-guard.spec.ts`: links after migration (`/1.1/…`, `/sxp/…`) and an old version 10 link;
 * - `src/state/router/router-sync.spec.ts`: a compressed version 11 link ("should unzip v11", hash lists of the 2.1
 *   data set, as in `src/tests/mocks/data.ts`), step links (`stepHref`), a small link (`getHash`) and the full state
 *   (`mockZip`, `mockZipPartial`) in bare and hashed form;
 * - `src/state/router/compression.spec.ts`: decompression and indexes.
 */
const migratedBare = '/1.1/list?v=12&o=coal*0.5&odr=0';
const migratedZip = '/sxp/list?z=eJxNkkuPqkAQhf9NLzpxwkvBRS94NjQiooIzbm4EUfEtoqKL-u03NZN5bD5O9ak6lVS4M1khL1aK1tsVze2xNdPxyDhU8j4t0soc7KvkrHphMA6sy.xWS9UyC5M03Ex0rd.0xuZu20rLrTp8X3Sqx2WjP2XnFc6aUDKbQSbxtOO928q8Cq5Pw3vGncAS0nC48fRI9dVbMB03YXY6bmZdfvdWqW2ExXk1ns6zdvjiUV5GYrurF5ezHZWBoteDrC5EtjV7Yrep2jwa7JbGzJQWU8e0b5PhetWPxvZzPUmLaGbXdpTnnvcWna.Ns76s44d56qzsw8q01v3rdmWmHx-jveXXy53SxqOznMdK3ApNc63XdRFx2fbODz3OtIVUOvu1P5g193FS-OKsGfvV0j5wOc72bXMfRsVbkfXae7rNs.6ut5kHSy7zYjO-ysFxdUz9ZDbqL7s3rYlGmpVeTvvy.S3wruZ8lC8fRnKeF1E9uob3uB6Evca.H6uV4NGq.z6ZrDtWZvKPQP2I-lE2e3jhZdTV5ro-829yPEzdfDJur80kV5p455z1D.XNkZ-Hcyf6R06MJ1STSMX2pGLOiVSML0nFvAup2FBBrEnFwgepmJuRillYWhaW6NoeTqSoOKlYjKVlYFSfVEwk6EaIEBHj2BSbN6RiAbq2jgZO2D1c9EJDwwAfIRABRnXJXZaqsmV7cE7Al-BdYKjAcA3hA9wMrDVYFrgK2B7wFGwOsQeWAU4fRAI8Ah4Cj8Gdgr2BIAFbB26A3YPwBYEGjg-OACcA0SU140fEidQszEnNkpaeqEQlrAtKZSqTmvlv9ElqFs1R45C4IT6VgtAQ2CLuiBbRQxgIFfFCYJh4IHSMQsPHWV-nVAHpcxk.4G4fm0aoQlQJGjWlEihfTddf7ZuUqoAx7vNb8R8l4m.liR-3-6OaP4tvv9rZUgevMaV4Ga-iF.pl-Nb3UVz7t911.2jvj-Z.IhekZgEeybUwKKb0H8XrJQqln8IfURM.CcUTJC9KqYy.Ql22jB-BnyDMIZqD3wVxA9EFoYDQQDxB3EG0IHogDBAqiBcIGcQDhA6-Cr4G.AChD2IEYYj.iLOA4AmuRQ7MpD2qksOhZjGY4JBDWbMBpOSQl0wjp2XNJFLlJQtJyTSak5L1PqnQlJRM.aRMM1KyL2BNZ.jYpTOSM5nkTCI5o12Eji.UoNZ.aKOlZQ__&v=12';
const legacyV10 = '/list?z=eJxFkctuwjAURP8mi1lUcUiALliQp3FKIRIBqZur0idVKQUKhS749t6RAkjx0dj3NXa-iwqh7y1DzKWtK0AtLV0GU-FXC2ZiIsy8FyO-IBJ0NNhF7M3H3uITRtKVonhW5GvFfUC8KcpfRTZVxNzGMbeMJjkraqpCMeI27rLVrcJVjA6JkhixbMLkd8WA0aTDACuSNgf9MRCygSUcMWCrCMbbFF.MpstyrqgOwAo-fCmfABg9sjfAUYYPlBHrdk2xOPp1bO2OxJ44EBzsaMG1CFpw7OV4a0eDlgHLWtvRQcHJp48lfdCmG1OVlxtvNMc.cV6xvUjbV9k6hZIdG1GchRs1InfnUHQWP9d5u4tMP4BUqoleX.IFsAZPbdw8QpZcMrPsKvOrLK6tHvnifJGMf9XSSg-BVAGYI3YM9MVWwFKqP54Z77WHu1ONUEbSRxstSb2tOkDp7Y3.D1ymp-M_&v=10';
const zippedV11 = '/2.1/list?z=eJw1j82KQzEIhd.GhTCgWc3mLNIMlIG-RJPJpVnYe7F.d9VnLwbGhRz184hPqNKKwsrKEbS2CzINFM6c6aky-o4yRbugkKPwiZWFkwirSIz8n.HJmDlO71-yxXEg647jO5PVDg3o7h0HWv8ciWxzKI3a4-ji0CRC1QbCuXqHUB0NQjbuEBrtNcFX-NZYte2GI.l1g9JqwbTljETNzlCh9rhGq-.TsN0eUdmOLxUR6kicZ.6hDs5UEZ9l.p4qcf4AKcJRGg__&v=11';
const smallState = '/2.0/list?o=steel-chest**1&v=12';
const machineStep = '/2.1/list?o=advanced-circuit**3&v=12';
const woodStep = '/2.1/list?o=wood&v=12';

/** `mockZip` and `mockZipPartial` from router-sync.spec.ts: the full version 12 state, bare and hashed (data set 2.1). */
const fullBare: Record<string, string | string[]> = {
  o: ['steel-chest**1'],
  e: ['2*efficiency-module', '2*speed-module', '*speed-module'], b: ['1*1*beacon*8', '1*2*beacon'],
  i: ['steel-chest*transport-belt*cargo-wagon'], r: ['steel-chest*assembling-machine-2*0*0*200*100'],
  mmr: 'assembling-machine-2~steel-furnace', mer: 'productivity-module~speed-module', mbe: '1', mfr: 'coal', odr: '2',
  mpr: '1', ibe: 'transport-belt', bmi: '100', bre: '0', icw: 'cargo-wagon~fluid-wagon', mbr: '1',
  mps: 'productivity-module', rnp: '1', cfa: '2', cma: '10', cun: '0', cex: '100', cmx: '-1000', iex: 'C', och: 'A',
  ich: 'C', rex: 'C', rch: 'C', tre: 'B', omt: '0', v: '12'
};
const fullHash: Record<string, string | string[]> = {
  o: ['C**1'],
  e: ['2*D', '2*A', '*A'], b: ['1*1*A*8', '1*2*A'], i: ['C*A*A'], r: ['C*L*0*0*200*100'], mmr: 'L~I', mer: 'G~A',
  mbe: '1', mfr: 'B', odr: '2', mpr: '1', ibe: 'A', bmi: '100', bre: '0', icw: 'A~B', mbr: '1', mps: 'G', rnp: '1',
  cfa: '2', cma: '10', cun: '0', cex: '100', cmx: '-1000', iex: 'C', och: 'A', ich: 'C', rex: 'C', rch: 'C', tre: 'B',
  omt: '0', v: '12'
};

/** `RouterSync.toString`: keys in the order they are written, an array is a repeated key. */
function toQuery(params: Record<string, string | string[]>): string {
  return Object.entries(params).flatMap(([key, value]) => (Array.isArray(value) ? value : [value]).map((entry) => `${key}=${entry}`)).join('&');
}

/** FactorioLab's `Compression.deflate`: deflate and base64 with the alphabet `…-.` and `_` padding. */
async function deflateLab(text: string): Promise<string> {
  const stream = new Blob([new TextEncoder().encode(text)]).stream().pipeThrough(new CompressionStream('deflate'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-.';
  let result = '';
  let i: number;
  for (i = 2; i < bytes.length; i += 3) {
    result += abc[bytes[i - 2]! >> 2]! + abc[((bytes[i - 2]! & 3) << 4) | (bytes[i - 1]! >> 4)]!
      + abc[((bytes[i - 1]! & 15) << 2) | (bytes[i]! >> 6)]! + abc[bytes[i]! & 63]!;
  }
  if (i === bytes.length + 1) result += `${abc[bytes[i - 2]! >> 2]}${abc[(bytes[i - 2]! & 3) << 4]}__`;
  if (i === bytes.length) {
    result += `${abc[bytes[i - 2]! >> 2]}${abc[((bytes[i - 2]! & 3) << 4) | (bytes[i - 1]! >> 4)]}${abc[(bytes[i - 1]! & 15) << 2]}_`;
  }
  return result;
}

function ok(result: FactorioLabImport): Extract<FactorioLabImport, { kind: 'ok' }> {
  if (result.kind !== 'ok') throw new Error(`Expected an imported link, got ${JSON.stringify(result)}`);
  return result;
}

const codes = (result: FactorioLabImport) => result.dropped.map(({ code }) => code);
const versions = { engine: '1.2.3', catalog: 'vanilla-2.1.28' };

describe('FactorioLab compression', () => {
  it('reads the base64 indices and mends a cut tail like FactorioLab', async () => {
    expect(idToN('JY')).toBe(600);
    expect(await inflateZip('eJwrSS0usS1JLS4BABKsA74_')).toBe('test=test');
    expect(await inflateZip('eJxLTAQAASUAww_')).toBe('aa');
    expect(await inflateZip('abcde')).toBeUndefined();
  });

  it('packs the hash lists without loss', () => {
    const list = ['a', null, 'b', 'b(1)', 'b(2)', 'b(3)', 'b(5)', 'c(1)', 'c(2)'];
    expect(unpackHashList(packHashList(list))).toEqual(list);
    for (const mod of Object.values(factorioLabMods)) {
      const items = unpackHashList(mod.hash.items);
      expect(items.length).toBeGreaterThan(300);
      expect(items).toContain('iron-plate');
    }
    expect(factorioLabCommit).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('FactorioLab link import', () => {
  it('refuses data sets without Factorio 2 hash lists and old formats', async () => {
    expect(await importFactorioLabLink(migratedBare)).toEqual({ kind: 'error', reason: 'unsupported-dataset', detail: '1.1', dropped: [] });
    expect(await importFactorioLabLink(`https://factoriolab.github.io${migratedZip}`))
      .toEqual({ kind: 'error', reason: 'unsupported-dataset', detail: 'sxp', dropped: [] });
    expect(await inflateZip(migratedZip.slice(migratedZip.indexOf('z=') + 2, migratedZip.indexOf('&v=')))).toMatch(/(^|&)v=12(&|$)/);
    expect(await importFactorioLabLink(legacyV10)).toEqual({ kind: 'error', reason: 'unsupported-version', detail: '10', dropped: [] });
    expect(await importFactorioLabLink('  ')).toMatchObject({ kind: 'error', reason: 'empty' });
    expect(await importFactorioLabLink('/2x1/list?z=%%%&v=12')).toMatchObject({ kind: 'error', reason: 'malformed' });
    // Names that every object has are ordinary names of parameters and data sets.
    expect(await importFactorioLabLink('/__proto__/list?v=11')).toMatchObject({ kind: 'error', reason: 'unsupported-dataset' });
    expect(await importFactorioLabLink('/2.0/list?v=11&__proto__=1&constructor=2')).not.toMatchObject({ kind: 'error', reason: 'malformed' });
    const bomb = deflateSync(Buffer.alloc(8 * 1024 * 1024, 32)).toString('base64').replace(/\+/g, '-').replace(/\//g, '.').replace(/=/g, '_');
    expect(await importFactorioLabLink(`/2.0/list?z=${bomb}&v=12`)).toMatchObject({ kind: 'error', reason: 'malformed' });
  });

  it('reads the same objective in a Factorio 2 data set', async () => {
    // Coal is mined, not produced: the site does not build it and says so.
    expect(await importFactorioLabLink(migratedBare.replace('/1.1/', '/2.0/')))
      .toEqual({ kind: 'error', reason: 'no-targets', dropped: [{ code: 'unknown-item', detail: 'coal' }] });
    const plates = ok(await importFactorioLabLink(migratedBare.replace('/1.1/', '/2.0/').replace('coal', 'iron-plate')));
    expect(plates.intent.targets).toEqual([{ itemId: 'iron-plate', ratePerSecond: 0.5 }]);
  });

  it('decodes a zipped version 11 link with the data set hash lists', async () => {
    const result = ok(await importFactorioLabLink(`https://factoriolab.github.io${zippedV11}`));
    expect(result.dataset).toBe('2.1');
    // Target: 1 belt of steel chests; the belt is `transport-belt` from `ibe`.
    expect(result.intent.targets).toEqual([{ itemId: 'steel-chest', ratePerSecond: 15 }]);
    expect(result.intent.options).toMatchObject({
      beltTier: 'yellow', preferredMachines: ['assembling-machine-2', 'steel-furnace'], modulePreset: 'none'
    });
    expect(codes(result)).toEqual(expect.arrayContaining([
      'fuel', 'bonuses', 'wagons', 'costs', 'net-production', 'proliferator', 'modules', 'item-settings', 'recipe-settings'
    ]));
    expect(result.dropped).toContainEqual({ code: 'modules', detail: 'productivity-module + speed-module' });
    expect(codes(result)).toEqual(expect.arrayContaining(['excluded-items', 'excluded-recipes', 'technologies']));
    expect(codes(result)).not.toContain('unknown-parameter');
  });

  it('reads belts as an objective unit and data set presets', async () => {
    const result = ok(await importFactorioLabLink(smallState));
    expect(result.intent.targets).toEqual([{ itemId: 'steel-chest', ratePerSecond: 15 }]);
    expect(result.intent.options.preferredMachines).toEqual(['assembling-machine-1', 'stone-furnace']);
    expect(result.dropped).toEqual([]);
  });

  it('reports objectives that have no counterpart', async () => {
    expect(await importFactorioLabLink(machineStep))
      .toEqual({ kind: 'error', reason: 'no-targets', dropped: [{ code: 'objective-unit', detail: 'advanced-circuit' }] });
    expect(await importFactorioLabLink(woodStep))
      .toEqual({ kind: 'error', reason: 'no-targets', dropped: [{ code: 'unknown-item', detail: 'wood' }] });
  });

  it('reads the full bare state and its hashed form identically', async () => {
    const bare = ok(await importFactorioLabLink(`/2.1/list?${toQuery(fullBare)}`));
    const { v, ...hashed } = fullHash;
    const zipped = ok(await importFactorioLabLink(`/2.1/list?z=${await deflateLab(toQuery({ ...hashed, v: v! }))}&v=12`));
    expect(zipped.intent).toEqual(bare.intent);
    expect(zipped.dropped.map(({ code }) => code).sort()).toEqual(bare.dropped.map(({ code }) => code).sort());
    expect(bare.intent.targets).toEqual([{ itemId: 'steel-chest', ratePerSecond: 15 }]);
    expect(bare.intent.options.preferredMachines).toEqual(['assembling-machine-2', 'steel-furnace']);
    expect(codes(bare)).toEqual(expect.arrayContaining([
      'excluded-items', 'excluded-recipes', 'technologies', 'maximize', 'beacon-receivers', 'item-settings', 'recipe-settings'
    ]));
  });

  it('maps modules, beacons, belts, machines and the display rate', async () => {
    const beaconed = ok(await importFactorioLabLink('/2.0/list?o=electronic-circuit*60&o=iron-gear-wheel*2&mpr=8&v=12'));
    expect(beaconed.intent.targets).toEqual([{ itemId: 'electronic-circuit', ratePerSecond: 1 }, { itemId: 'iron-gear-wheel', ratePerSecond: 2 / 60 }]);
    expect(beaconed.intent.options).toMatchObject({
      beltTier: 'blue', modulePreset: 'beaconed-t3', beaconDensity: 8, preferredMachines: ['assembling-machine-3', 'electric-furnace']
    });
    expect(beaconed.form.mode).toBe('advanced');

    const twelve = ok(await importFactorioLabLink('/2.0/list?o=electronic-circuit*1&odr=0&mpr=12&v=12'));
    expect(twelve.intent.options).toMatchObject({ modulePreset: 'beaconed-t3', beaconDensity: 'auto' });
    expect(twelve.dropped).toEqual([{ code: 'beacon-count', detail: '12' }]);

    // `2x1` opens as Space Age on Nauvis, the turbo belt and the foundry have
    // counterparts; quality and module level still do not.
    const space = ok(await importFactorioLabLink('/2x1/list?o=processing-unit*1/2&odr=0&ibe=turbo-transport-belt(5)~pump&mmr=foundry~assembling-machine-2&mer=productivity-module-2&v=12'));
    expect(space.game).toBe('space-age');
    expect(space.surfaceId).toBe('nauvis');
    expect(space.intent.targets).toEqual([{ itemId: 'processing-unit', ratePerSecond: 0.5 }]);
    expect(space.intent.options).toMatchObject({
      gameVersion: 'space-age', surfaceId: 'nauvis', beltTier: 'turbo', modulePreset: 'prod-only',
      // Nauvis machine order: the FactorioLab rank puts assembler 2 in place of assembler 3, the foundry is already first.
      preferredMachines: ['foundry', 'electromagnetic-plant', 'cryogenic-plant', 'crusher', 'recycler', 'captive-biter-spawner',
        'oil-refinery', 'chemical-plant', 'centrifuge', 'assembling-machine-2', 'assembling-machine-3', 'biochamber', 'electric-furnace',
        'rocket-silo', 'biolab', 'lab']
    });
    expect(space.dropped).toEqual([
      { code: 'quality', detail: 'turbo-transport-belt(5)' }, { code: 'module-tier', detail: 'productivity-module-2' }
    ]);

    const simple = ok(await importFactorioLabLink('/2.1/list?o=automation-science-pack*30&o=automation-science-pack*30&v=12'));
    expect(simple.intent.targets).toEqual([{ itemId: 'automation-science-pack', ratePerSecond: 1 }]);
    expect(simple.form.rows.map(({ itemId, rate, unit }) => ({ itemId, rate, unit })))
      .toEqual([{ itemId: 'automation-science-pack', rate: '60', unit: 'minute' }]);

    const mixed = ok(await importFactorioLabLink('/2.0/list?o=iron-plate*1*0*1&o=copper-plate*3%201/2*0*0*assembling-machine-1&o=iron-gear-wheel*=2&o=steel-plate*2*2&v=12'));
    expect(mixed.intent.targets).toEqual([{ itemId: 'copper-plate', ratePerSecond: 3.5 / 60 }]);
    expect(codes(mixed)).toEqual(['objective-type', 'objective-settings', 'objective-value', 'objective-unit']);
  });

  it('round-trips every imported factory through our own link and form', async () => {
    const links = [zippedV11, smallState, `/2.1/list?${toQuery(fullBare)}`, '/2.0/list?o=electronic-circuit*60&mpr=8&v=12'];
    for (const link of links) {
      const result = ok(await importFactorioLabLink(link));
      const decoded = decodeFactoryHash(`#${encodeFactoryHash(result.intent, versions)}`, versions);
      expect(decoded).toEqual({ kind: 'ok', intent: result.intent, planner: 'linear' });
      if (decoded.kind !== 'ok') continue;
      const reopened = formFromIntent(decoded.intent);
      const strip = (form: typeof reopened) => ({ ...form, rows: form.rows.map(({ key: _key, ...row }) => row) });
      expect(strip(reopened)).toEqual(strip(result.form));
      // The same input gives the same request.
      expect(ok(await importFactorioLabLink(link)).intent).toEqual(result.intent);
    }
  });
});
