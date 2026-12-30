import type { ProductionIntent } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { decodeFactoryHash, encodeFactoryHash, LINK_SCHEMA_VERSION, normalizeIntent } from '../../apps/web/src/share/factoryLink';

const versions = { engine: '1.2.3', catalog: 'vanilla-2.1.28' };
const intent: ProductionIntent = {
  layoutMode: 'compact-factory',
  targets: [{ itemId: 'electronic-circuit', ratePerSecond: 2.5 }, { itemId: 'automation-science-pack', ratePerSecond: 1 / 60 }],
  options: {
    gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
    optimizationProfile: 'cheap', modulePreset: 'beaconed-t3', beaconDensity: 4, snapToGrid: true
  }
};

function hashOf(payload: unknown): string {
  return `#f=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
}

describe('factory link', () => {
  it('round-trips an intent through the URL hash', () => {
    const hash = encodeFactoryHash(intent, versions);
    expect(hash).toMatch(/^f=[A-Za-z0-9_-]+$/);
    expect(decodeFactoryHash(`#${hash}`, versions)).toEqual({ kind: 'ok', intent, planner: 'linear' });
  });

  it('keeps supplied items and refuses a damaged list', () => {
    const supplied: ProductionIntent = {
      ...intent, options: { ...intent.options, suppliedItems: [{ itemId: 'iron-plate' }, { itemId: 'copper-plate', quality: 'rare' }] }
    };
    expect(decodeFactoryHash(`#${encodeFactoryHash(supplied, versions)}`, versions)).toEqual({ kind: 'ok', intent: supplied, planner: 'linear' });
    // An empty list means the same as a missing field; a schema 3 link is read as is.
    expect(normalizeIntent({ ...intent, options: { ...intent.options, suppliedItems: [] } })).toEqual(normalizeIntent(intent));
    expect(decodeFactoryHash(hashOf({ s: 3, e: '1.2.3', c: versions.catalog, i: intent, p: 'linear' }), versions))
      .toEqual({ kind: 'ok', intent, planner: 'linear' });
    for (const suppliedItems of ['iron-plate', ['iron-plate'], [{}], [{ itemId: 'a b' }], [{ itemId: 'iron-plate', quality: 1 }], [{ itemId: 'water', temperature: 'hot' }]]) {
      expect(decodeFactoryHash(hashOf({ s: 4, e: '1.2.3', c: 'x', i: { ...intent, options: { ...intent.options, suppliedItems } }, p: 'linear' }), versions))
        .toEqual({ kind: 'error', reason: 'invalid-intent' });
    }
  });

  it('keeps exact rates and the legacy ratePerSec spelling', () => {
    const legacy = { ...intent, targets: [{ itemId: 'iron-plate', ratePerSec: 30 }] } as ProductionIntent;
    const decoded = decodeFactoryHash(`#${encodeFactoryHash(legacy, versions)}`, versions);
    expect(decoded).toMatchObject({ kind: 'ok', intent: { targets: [{ itemId: 'iron-plate', ratePerSecond: 30 }] } });
    expect(normalizeIntent(intent).targets?.[1]?.ratePerSecond).toBe(1 / 60);
  });

  it('warns when the link comes from another engine or catalog version', () => {
    const hash = `#${encodeFactoryHash(intent, { engine: '0.0.9', catalog: 'vanilla-2.0.0' })}`;
    expect(decodeFactoryHash(hash, versions)).toEqual({
      kind: 'ok', intent, planner: 'linear',
      engineMismatch: { linked: '0.0.9', current: '1.2.3' },
      catalogMismatch: { linked: 'vanilla-2.0.0', current: 'vanilla-2.1.28' }
    });
  });

  it('ignores hashes without a factory', () => {
    expect(decodeFactoryHash('', versions)).toEqual({ kind: 'none' });
    expect(decodeFactoryHash('#section', versions)).toEqual({ kind: 'none' });
  });

  it('reports damaged hashes instead of throwing', () => {
    for (const hash of ['#f=', '#f=%%%', '#f=bm90IGpzb24', hashOf([1, 2]), hashOf({ s: '1' }), hashOf({ s: 1, e: 2, c: 'x', i: intent })]) {
      expect(decodeFactoryHash(hash, versions), hash).toEqual({ kind: 'error', reason: 'malformed' });
    }
  });

  it('rejects an unknown schema version', () => {
    expect(decodeFactoryHash(hashOf({ s: LINK_SCHEMA_VERSION + 1, e: '1.2.3', c: 'x', i: intent }), versions))
      .toEqual({ kind: 'error', reason: 'unsupported-schema', schemaVersion: LINK_SCHEMA_VERSION + 1 });
  });

  it('rejects invalid intent fields', () => {
    const broken: unknown[] = [
      { ...intent, targets: [] },
      { ...intent, targets: [{ itemId: 'iron-plate', ratePerSecond: 0 }] },
      { ...intent, targets: [{ itemId: 'iron-plate', ratePerSecond: 'fast' }] },
      { ...intent, targets: [{ itemId: '<script>', ratePerSecond: 1 }] },
      { ...intent, layoutMode: 'spaghetti' },
      { ...intent, options: { ...intent.options, beltTier: 'green' } },
      { ...intent, options: { ...intent.options, beaconDensity: 3 } },
      { ...intent, options: { ...intent.options, snapToGrid: { width: -32 } } }
    ];
    for (const value of broken) {
      expect(decodeFactoryHash(hashOf({ s: LINK_SCHEMA_VERSION, e: '1.2.3', c: 'x', i: value }), versions))
        .toEqual({ kind: 'error', reason: 'invalid-intent' });
    }
  });

  it('drops unknown fields so a link cannot smuggle extra options', () => {
    const decoded = decodeFactoryHash(hashOf({
      s: LINK_SCHEMA_VERSION, e: versions.engine, c: versions.catalog, p: 'linear',
      i: { ...intent, extra: true, options: { ...intent.options, debug: 1 } }
    }), versions);
    expect(decoded).toEqual({ kind: 'ok', intent, planner: 'linear' });
  });

  it('carries the planner since schema 3', () => {
    expect(LINK_SCHEMA_VERSION).toBe(6);
    const hash = encodeFactoryHash(intent, versions, 'highs');
    expect(JSON.parse(Buffer.from(hash.slice(2), 'base64url').toString())).toMatchObject({ s: 6, p: 'highs' });
    expect(decodeFactoryHash(`#${hash}`, versions)).toEqual({ kind: 'ok', intent, planner: 'highs' });
    expect(decodeFactoryHash(`#${encodeFactoryHash(intent, versions)}`, versions)).toMatchObject({ planner: 'linear' });
  });

  it('opens links of schemas 1 and 2 with the linear planner', () => {
    for (const s of [1, 2]) {
      expect(decodeFactoryHash(hashOf({ s, e: versions.engine, c: versions.catalog, i: intent }), versions))
        .toEqual({ kind: 'ok', intent, planner: 'linear' });
      // The planner field is not read in the old schema: the old site never made such a link.
      expect(decodeFactoryHash(hashOf({ s, e: versions.engine, c: versions.catalog, i: intent, p: 'highs' }), versions))
        .toMatchObject({ planner: 'linear' });
    }
  });

  it('rejects a schema 3 link without a known planner', () => {
    for (const p of [undefined, 'simplex', 1]) {
      expect(decodeFactoryHash(hashOf({ s: 3, e: versions.engine, c: versions.catalog, i: intent, p }), versions))
        .toEqual({ kind: 'error', reason: 'invalid-intent' });
    }
  });
});
