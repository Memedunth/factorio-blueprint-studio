import { deflateSync } from 'node:zlib';
import { spaceAgePreferredMachines } from '@fbs/data';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { baseGameData, loadGameData } from '../../apps/web/src/catalog/gameData';
import type { GameData } from '../../apps/web/src/catalog/gameData';
import { buildIntent, sciencePresetData, scienceRows } from '../../apps/web/src/form/factoryForm';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { localeTexts } from '../../apps/web/src/i18n/locale';
import { normalizeIntent } from '../../apps/web/src/share/factoryLink';
import { factorioLabMods } from '../../apps/web/src/share/factorioLab/factorioLabData';
import { splitQuality, unpackHashList } from '../../apps/web/src/share/factorioLab/hashList';
import { gameDataIdOfDataset, importFactorioLabLink } from '../../apps/web/src/share/factorioLabLink';
import type { FactorioLabImport } from '../../apps/web/src/share/factorioLabLink';

// Vite puts `highs.wasm` among the build assets (`?url`); in Node the solver finds the WASM in the package itself.
vi.mock('../../apps/web/src/generation/highsPlanner', async () => {
  const { HighsProductionSolver: Solver } = await import('@fbs/solver-highs');
  return { createHighsSolver: () => new Solver({ selectLoadouts: true }) };
});

const timeout = 120_000;

/** Hash list index -> ID of a compressed link (the inverse of `idToN`, FactorioLab's `Compression.nToId`). */
function nToId(n: number): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-.';
  let id = '';
  do {
    id = abc[n % abc.length]! + id;
    n = Math.floor(n / abc.length);
  } while (n > 0);
  return id;
}

/** FactorioLab's `Compression.deflate`, as in `factorioLabLink.test.ts`: zlib deflate and base64 with the alphabet `…-.`. */
function deflateLab(text: string): string {
  const bytes = new Uint8Array(deflateSync(Buffer.from(text, 'utf8')));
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

const spaceAgeOnly = ['turbo-transport-belt', 'foundry', 'electromagnetic-plant', 'cryogenic-plant', 'biochamber', 'crusher',
  'big-mining-drill', 'tungsten-plate', 'metallurgic-science-pack', 'promethium-science-pack'];

describe('FactorioLab data sets', () => {
  it('opens each data set by what its hash lists contain', () => {
    const contents = Object.fromEntries(Object.entries(factorioLabMods).map(([id, mod]) => {
      const listed = new Set([...unpackHashList(mod.hash.items), ...unpackHashList(mod.hash.machines)]);
      const quality = unpackHashList(mod.hash.items).some((entry) => !!entry && splitQuality(entry).quality > 0);
      return [id, { spaceAge: spaceAgeOnly.filter((entry) => listed.has(entry)).length, quality, opens: gameDataIdOfDataset(id) }];
    }));
    expect(contents).toEqual({
      '2x1': { spaceAge: spaceAgeOnly.length, quality: true, opens: 'space-age' },
      spa: { spaceAge: spaceAgeOnly.length, quality: true, opens: 'space-age' },
      '2q1': { spaceAge: 0, quality: true, opens: 'base' },
      '2.1': { spaceAge: 0, quality: false, opens: 'base' },
      '2.0': { spaceAge: 0, quality: false, opens: 'base' }
    });
    expect(gameDataIdOfDataset('1.1')).toBeUndefined();
  });

  it('a base game link is parsed without the Space Age data', async () => {
    const never = () => Promise.reject(new Error('must not load'));
    const result = ok(await importFactorioLabLink('/2.0/list?o=electronic-circuit*60&v=12', never));
    expect(result).toMatchObject({ dataset: '2.0', game: 'base' });
    expect(result.surfaceId).toBeUndefined();
    expect(result.intent.options.gameVersion).toBe('vanilla-2.0');
    const quality = ok(await importFactorioLabLink('/2q1/list?o=electronic-circuit(2)*60&v=12', never));
    expect(quality).toMatchObject({ game: 'base', dropped: [{ code: 'quality', detail: 'electronic-circuit(2)' }] });
  });
});

describe('a Space Age FactorioLab link', () => {
  let spaceAge: GameData;

  beforeAll(async () => {
    spaceAge = await loadGameData('space-age');
  });

  /**
   * A compressed `2x1` link assembled from the hash lists of the data set: 90 electronic circuits per minute, turbo belt,
   * electromagnetic plant and assembler 3, planets (`loc`; the value is opaque, the FactorioLab snapshot has no location
   * encoding).
   */
  function zippedSpaceAgeLink(): string {
    const mod = factorioLabMods['2x1']!;
    const index = (list: string, id: string) => nToId(unpackHashList(list).indexOf(id));
    const query = [
      `o=${index(mod.hash.items, 'electronic-circuit')}*90`,
      `ibe=${index(mod.hash.belts, 'turbo-transport-belt')}`,
      `mmr=${index(mod.hash.machines, 'electromagnetic-plant')}~${index(mod.hash.machines, 'assembling-machine-3')}`,
      'loc=A'
    ].join('&');
    return `https://factoriolab.github.io/2x1/list?z=${deflateLab(query)}&v=12`;
  }

  it('maps targets, belt, machines and the surface onto the Space Age data', async () => {
    const result = ok(await importFactorioLabLink(zippedSpaceAgeLink(), loadGameData));
    expect(result).toMatchObject({ dataset: '2x1', game: 'space-age', surfaceId: 'nauvis' });
    expect(result.intent.targets).toEqual([{ itemId: 'electronic-circuit', ratePerSecond: 1.5 }]);
    expect(result.intent.options).toMatchObject({
      gameVersion: 'space-age', surfaceId: 'nauvis', beltTier: 'turbo', modulePreset: 'none',
      // The FactorioLab rank (electromagnetic plant, assembler 3) matches the Nauvis order, so the request carries it.
      preferredMachines: spaceAgePreferredMachines.nauvis
    });
    expect(result.dropped).toEqual([{ code: 'locations' }]);
  });

  it('generates the same blueprint as the same request typed into the form', async () => {
    const result = ok(await importFactorioLabLink(zippedSpaceAgeLink(), loadGameData));
    const typed = normalizeIntent(buildIntent(result.form.rows, result.form.options, result.form.mode, { game: spaceAge, surfaceId: 'nauvis' }));
    expect(typed).toEqual(result.intent);
    const generator = new InProcessGenerator();
    const imported = await generator.generate(result.intent, { planner: 'highs' });
    const fromForm = await generator.generate(typed, { planner: 'highs' });
    expect(imported.kind).toBe('success');
    expect(fromForm.kind).toBe('success');
    if (imported.kind === 'success' && fromForm.kind === 'success') {
      expect(imported.artifact.blueprintString).toBe(fromForm.artifact.blueprintString);
    }
  }, timeout);

  it('reports when the Space Age data cannot be loaded', async () => {
    const failing = () => Promise.reject(new Error('chunk failed'));
    expect(await importFactorioLabLink('/2x1/list?o=iron-plate*60&v=12', failing))
      .toEqual({ kind: 'error', reason: 'game-data', detail: 'chunk failed', dropped: [] });
    // Without a readable version no data is loaded at all.
    expect(await importFactorioLabLink('/spa/list?o=iron-plate*60&v=10', failing)).toMatchObject({ kind: 'error', reason: 'unsupported-version' });
  });
});

describe('science preset data', () => {
  it('base game keeps the vanilla packs; Space Age takes them from its catalog', async () => {
    const base = sciencePresetData(baseGameData);
    expect(base.packs).toHaveLength(6);
    expect(base.researchPacks).toEqual(base.packs);
    const spaceAge = await loadGameData('space-age');
    const data = sciencePresetData(spaceAge);
    expect(data.packs).toEqual(spaceAge.sciencePacks);
    expect(data.packs).toEqual(expect.arrayContaining(['metallurgic-science-pack', 'promethium-science-pack', ...base.packs]));
    expect(data.rocketComponents).toEqual(['processing-unit', 'low-density-structure', 'rocket-fuel']);
    // Labs stand in for the packs the research consumes; Space Age packs stay targets.
    const rows = scienceRows({ spm: 60, packs: new Set(data.packs), labs: true, silo: false, rocket: false }, spaceAge);
    expect(rows.map(({ itemId }) => itemId)).toEqual(['research', ...data.packs.filter((id) => !data.researchPacks.includes(id))]);
    expect(rows.every(({ rate, unit }) => rate === '60' && unit === 'minute')).toBe(true);
  });

  it('every new text exists in both languages', () => {
    for (const locale of ['en', 'uk'] as const) {
      for (const key of ['flab.error.game-data', 'flab.drop.locations', 'science.labsHintSpaceAge'] as const) {
        expect(localeTexts(locale).site[key], `${locale} ${key}`).toBeTruthy();
      }
      expect(Object.keys(localeTexts(locale).site)).not.toContain('flab.drop.dataset');
    }
    expect(Object.keys(localeTexts('uk').site).sort()).toEqual(Object.keys(localeTexts('en').site).sort());
  });
});
