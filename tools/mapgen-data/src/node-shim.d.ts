/**
 * Node API declarations for this tool: only what the stand (`tools/ingame-verify/src/node-shim.d.ts`) lacks.
 * `@types/node` is deliberately not added to the monorepo.
 */

declare module 'node:zlib' {
  export function gzipSync(data: string, options?: { level?: number }): Uint8Array;
}
