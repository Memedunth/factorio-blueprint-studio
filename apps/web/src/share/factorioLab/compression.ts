/**
 * Decoding of compressed FactorioLab links (the `z` parameter).
 *
 * Ported from FactorioLab, `src/state/router/compression.ts` (https://github.com/factoriolab/factoriolab,
 * for the commit see `factorioLabCommit`), © 2020-2026 Doug Broad, MIT licence; the full text is in `LICENSE.factoriolab`
 * next to this file. Only reading is taken: the base64 alphabet, hash list indices (`idToN`) and inflating with
 * "patching" of a truncated tail. The browser's built-in `DecompressionStream` inflates, without network access.
 */
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-.';
const radix = alphabet.length;
const codes: ReadonlyMap<string, number> = new Map([...alphabet].map((char, index) => [char, index]));

/** Index into a hash list from an ID of a compressed link: FactorioLab base64, most significant digit first. */
export function idToN(id: string): number {
  let n = 0;
  for (const char of id) {
    const code = codes.get(char);
    if (code === undefined) return NaN;
    n = n * radix + code;
  }
  return id.length ? n : NaN;
}

/** Bytes from FactorioLab base64: `_` is padding at the end. An invalid string gives `undefined`. */
function base64ToBytes(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (text.length % 4 !== 0) return undefined;
  const padding = text.indexOf('_');
  if (padding !== -1 && padding < text.length - 2) return undefined;
  const missing = text.endsWith('__') ? 2 : text.endsWith('_') ? 1 : 0;
  const bytes = new Uint8Array(3 * (text.length / 4));
  const code = (char: string) => char === '_' ? 0 : codes.get(char);
  for (let i = 0, j = 0; i < text.length; i += 4, j += 3) {
    const quad = [code(text[i]!), code(text[i + 1]!), code(text[i + 2]!), code(text[i + 3]!)];
    if (quad.some((value) => value === undefined)) return undefined;
    const [a, b, c, d] = quad as [number, number, number, number];
    const buffer = (a << 18) | (b << 12) | (c << 6) | d;
    bytes[j] = buffer >> 16;
    bytes[j + 1] = (buffer >> 8) & 0xff;
    bytes[j + 2] = buffer & 0xff;
  }
  return bytes.slice(0, bytes.length - missing);
}

/** The settings of a link take a few kilobytes, while a short string can unpack to gigabytes. */
const mostInflated = 4 * 1024 * 1024;

async function inflateBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.length;
    if (size > mostInflated) {
      void reader.cancel();
      throw new RangeError('The link unpacks to too much');
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text + decoder.decode();
}

async function tryInflate(text: string): Promise<string | undefined> {
  const bytes = base64ToBytes(text);
  if (!bytes) return undefined;
  try {
    const result = await inflateBytes(bytes);
    return result || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Inflates `z`. Like FactorioLab, it tries to append one tail character lost in copying (`-`, `.`, `_`).
 * Old links (version 0) encoded `+`, `/`, `=`; they are replaced with the current characters.
 */
export async function inflateZip(zip: string): Promise<string | undefined> {
  const safe = zip.replace(/\+/g, '-').replace(/\//g, '.').replace(/=/g, '_');
  for (const tail of ['', '-', '.', '_']) {
    const result = await tryInflate(safe + tail);
    if (result !== undefined) return result;
  }
  return undefined;
}
