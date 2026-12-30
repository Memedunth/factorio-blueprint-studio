declare module 'node:zlib' {
  export function deflateSync(input: string): { toString(encoding: 'base64'): string };
  export function gzipSync(input: string): Buffer;
  export function gunzipSync(input: Buffer): Buffer;
}
