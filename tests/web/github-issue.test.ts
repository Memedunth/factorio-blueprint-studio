import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { REPO_URL } from '../../apps/web/build/seo.mjs';
import { brokenBlueprintIssue, crashIssue, maxIssueUrlLength, repositoryUrl } from '../../apps/web/src/share/githubIssue';
import { sha256Hex } from '../../apps/web/src/share/sha256';

const facts = { engine: '0.1.0', gameData: 'vanilla-2.1.28-r3', sha256: 'ab'.repeat(32), blueprints: 1, improved: false };
const link = 'https://site.example/#f=request';

/** Every filled field is an `id` of the form, otherwise GitHub drops it without a word. */
function expectKnownFields(url: string) {
  const { searchParams } = new URL(url);
  const form = readFileSync(new URL(`../../.github/ISSUE_TEMPLATE/${searchParams.get('template')}`, import.meta.url), 'utf8');
  const ids = [...form.matchAll(/^ {4}id: (\S+)$/gm)].map(([, id]) => id);
  for (const field of searchParams.keys()) if (field !== 'template') expect(ids).toContain(field);
}

describe('prefilled GitHub issues', () => {
  it('fill the forms of this repository by their field ids', () => {
    expect(repositoryUrl).toBe(REPO_URL);
    const broken = brokenBlueprintIssue({ link, ...facts });
    const crash = crashIssue({ address: link, engine: '0.1.0', error: 'Error: x', browser: 'Firefox' });
    for (const { url, linkLeftOut } of [broken, crash]) {
      expect(url.startsWith(`${repositoryUrl}/issues/new?template=`)).toBe(true);
      expect(linkLeftOut).toBe(false);
      expectKnownFields(url);
    }
    const request = new URL(broken.url).searchParams.get('request')!;
    expect(request.split('\n')[0]).toBe(link);
    expect(request).toContain('Engine 0.1.0, game data vanilla-2.1.28-r3');
    expect(request).toContain('SHA-256: abababababab,');
  });

  it('say that the link of an improved blueprint builds another one', () => {
    expect(new URL(brokenBlueprintIssue({ link, ...facts, improved: true }).url).searchParams.get('request')).toContain('improved after generating');
  });

  it('stay short: a long link is replaced by a request to paste it, a long error is cut', () => {
    const long = `${link}${'A'.repeat(20_000)}`;
    for (const issue of [brokenBlueprintIssue({ link: long, ...facts, improved: true }),
      crashIssue({ address: long, engine: '0.1.0', error: 'ї'.repeat(20_000), browser: 'ї'.repeat(20_000) })]) {
      expect(issue.linkLeftOut).toBe(true);
      expect(issue.url).toContain('paste+it+here');
      expect(issue.url).not.toContain('AAAA');
    }
    expect(brokenBlueprintIssue({ link: long, ...facts }).url.length).toBeLessThan(maxIssueUrlLength);
  });

  it('carry the same hash as other tools give', async () => {
    expect(await sha256Hex('0eNq')).toBe(createHash('sha256').update('0eNq').digest('hex'));
  });
});
