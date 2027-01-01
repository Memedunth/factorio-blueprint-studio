/** SHA-256 of a text in hex; `undefined` where the browser gives no Web Crypto (a page that is not HTTPS). */
export async function sha256Hex(text: string): Promise<string | undefined> {
  const { subtle } = globalThis.crypto ?? {};
  if (!subtle) return undefined;
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
