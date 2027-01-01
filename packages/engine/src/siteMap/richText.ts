/** Things the game draws as an icon in a text, and what their tags are called. */
export const richTextThings = ['item', 'fluid', 'recipe', 'entity', 'technology', 'virtual-signal', 'tile', 'quality', 'planet', 'space-location'] as const;
export type RichTextThing = typeof richTextThings[number];

const id = /^[\w-]+$/;
/** The tag `[color=…]` or `[font=…]`, and the end of one. */
const style = /^(?:(?:color|font)=.+|[/.](?:color|font))$/;
/** Players write words with these: they are letters of the text, not names of things. */
const letterSignal = /^signal-([A-Z\d])$/;
const isWord = (char: string) => /[\p{L}\p{N}]/u.test(char);

/** What a tag stands for; `undefined`: this is not a tag of a thing, or it is damaged. */
function readThing(tag: string): { thing: RichTextThing; name: string; quality?: string } | undefined {
  const [, type, value = ''] = /^([a-z-]+)=(.*)$/.exec(tag) ?? [];
  // `[img=item/iron-plate]`, and with a dot as older versions of the game wrote it.
  const [, kind = type, path = value] = (type === 'img' && /^([a-z-]+)[/.](.*)$/.exec(value)) || [];
  const [name = '', quality, ...rest] = path.split(',');
  const thing = richTextThings.find((known) => known === kind);
  if (!thing || !id.test(name) || rest.length) return undefined;
  if (quality === undefined) return { thing, name };
  const [key, level = ''] = quality.split('=');
  return key === 'quality' && id.test(level) ? { thing, name, quality: level } : undefined;
}

/**
 * A name or description of a blueprint as plain words: the icons of the game's rich text become names, colours and fonts
 * go. A tag that is unknown or damaged stays as it is written. The text comes from anybody, so each character is looked at
 * a fixed number of times.
 */
export function readRichText(text: string, nameOf: (thing: RichTextThing, id: string) => string): string {
  if (!text.includes('[')) return text;
  const parts: string[] = [];
  let last = '';
  let isAfterName = false;
  /** Spaces after a name: they part words, but two names need a comma. */
  let gap = '';
  const add = (part: string, isName: boolean) => {
    if (!part) return;
    if (isAfterName && !isName && !part.trim()) {
      gap += part;
      return;
    }
    // Icons may touch each other and the words around them, names may not.
    if (isName && isAfterName) parts.push(', ');
    else parts.push(gap || ((isName || isAfterName) && isWord(last) && isWord(part.charAt(0)) ? ' ' : ''));
    parts.push(part);
    last = part.charAt(part.length - 1);
    isAfterName = isName;
    gap = '';
  };
  let end = 0;
  for (const match of text.matchAll(/\[([^[\]]+)\]/g)) {
    add(text.slice(end, match.index), false);
    end = match.index + match[0].length;
    if (style.test(match[1]!)) continue;
    const read = readThing(match[1]!);
    const letter = read?.thing === 'virtual-signal' && letterSignal.exec(read.name)?.[1];
    if (!read || letter) {
      add(letter || match[0], false);
      continue;
    }
    const { thing, name, quality } = read;
    add(`${nameOf(thing, name)}${quality && quality !== 'normal' ? ` (${nameOf('quality', quality)})` : ''}`, true);
  }
  add(text.slice(end), false);
  return parts.join('').trim();
}
