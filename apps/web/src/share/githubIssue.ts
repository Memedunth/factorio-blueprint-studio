/** The same address as `REPO_URL` in `apps/web/build/seo.mjs`. */
export const repositoryUrl = 'https://github.com/Memedunth/factorio-blueprint-studio';

/** GitHub refuses addresses of about 8 KB; the rest is a margin for its own redirect to the sign-in page. */
export const maxIssueUrlLength = 6000;
/** Error and browser texts longer than this are cut: two of them fit even when each character takes nine in an address. */
const maxTextLength = 250;
const hashLength = 12;

/** Stands in the form instead of an address that does not fit. The issue is read by the maintainers, so it is in English. */
const pasteLink = '(The link was too long to fill in. Press "Link" on the site and paste it here.)';
/** A crashed page has no "Link" button. */
const pasteAddress = '(The address was too long to fill in. Copy it from the address bar of the browser and paste it here.)';

/** A form of `.github/ISSUE_TEMPLATE` with its fields filled in by their `id`. */
function issueUrl(template: string, fields: Readonly<Record<string, string>>): string {
  return `${repositoryUrl}/issues/new?${new URLSearchParams({ template, ...fields }).toString()}`;
}

export interface IssueLink {
  url: string;
  /** The request link did not fit: the player has to paste it. */
  linkLeftOut: boolean;
}

function fitted(link: string, note: string, build: (link: string) => string): IssueLink {
  const url = build(link);
  return url.length <= maxIssueUrlLength ? { url, linkLeftOut: false } : { url: build(note), linkLeftOut: true };
}

/** "Blueprint does not work" form. What happened in the game and the game version are for the player to write. */
export function brokenBlueprintIssue({ link, engine, gameData, sha256, blueprints, improved }: {
  link: string;
  engine: string;
  gameData: string;
  /** SHA-256 of the string the copy button gives. */
  sha256: string | undefined;
  /** How many blueprints that string holds. */
  blueprints: number;
  /** The blueprint came from the improver: the link alone builds another one. */
  improved: boolean;
}): IssueLink {
  const facts = [
    `Engine ${engine}, game data ${gameData}`,
    `Blueprint SHA-256: ${sha256?.slice(0, hashLength) ?? 'not available'}, blueprints in the string: ${blueprints}`,
    ...(improved ? ['This blueprint was improved after generating, so the link builds another one. Blueprint string:', ''] : [])
  ].join('\n');
  return fitted(link, pasteLink, (shown) => issueUrl('broken-blueprint.yml', { request: `${shown}\n\n${facts}` }));
}

/** "Problem with the site" form for an interface that crashed. */
export function crashIssue({ address, engine, error, browser }: { address: string; engine: string; error: string; browser: string }): IssueLink {
  return fitted(address, pasteAddress, (link) => issueUrl('site-bug.yml', {
    happened: `The page stopped with an error: ${error.slice(0, maxTextLength)}\nEngine ${engine}\n\nWhat I did before it: `,
    link, browser: browser.slice(0, maxTextLength)
  }));
}
