/**
 * Minimal declarations of the Node API used by the quality scoreboard.
 *
 * `@types/node` is deliberately not added to the monorepo (see `tools/ingame-verify/src/node-shim.d.ts`): global
 * `process` and `Buffer` would become visible in `packages/engine`, which must stay browser-only.
 */

declare const process: {
  readonly argv: string[];
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  exitCode?: number;
  readonly stdout: { write(text: string): boolean; readonly isTTY?: boolean };
};

declare module 'node:fs' {
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function readFileSync(path: string): Uint8Array;
  export function statSync(path: string): { size: number };
  export function writeFileSync(path: string, data: string): void;
}

declare module 'node:crypto' {
  export function createHash(algorithm: 'sha256'): { update(data: string): { digest(encoding: 'hex'): string } };
}

declare module 'node:zlib' {
  export function gzipSync(data: Uint8Array, options?: { level?: number }): Uint8Array;
  export function brotliCompressSync(data: Uint8Array): Uint8Array;
}

declare module 'node:os' {
  export function cpus(): Array<{ model: string; speed: number }>;
  export function totalmem(): number;
}

declare module 'node:path' {
  const path: {
    join(...parts: string[]): string;
    resolve(...parts: string[]): string;
    dirname(file: string): string;
    relative(from: string, to: string): string;
  };
  export default path;
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string;
}

declare module 'node:child_process' {
  export function execFileSync(file: string, args: readonly string[], options: { encoding: 'utf8'; stdio?: Array<'ignore' | 'pipe'> }): string;
}
