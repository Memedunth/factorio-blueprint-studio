/**
 * Minimal Node API declarations for the differential validator stand (without `@types/node`, so that the
 * `packages/engine` core stays browser-only).
 */

declare const process: {
  readonly argv: string[];
  readonly env: Record<string, string | undefined>;
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  exitCode?: number;
  exit(code?: number): never;
  readonly stdout: { write(text: string): boolean };
};

declare module 'node:fs' {
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function readFileSync(path: string): Uint8Array;
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function writeFileSync(path: string, data: string | Uint8Array): void;
  export function readdirSync(path: string): string[];
}

declare module 'node:zlib' {
  export function gzipSync(data: Uint8Array, options?: { level?: number }): Uint8Array;
  export function gunzipSync(data: Uint8Array): Uint8Array;
}

declare module 'node:os' {
  export function cpus(): Array<{ model: string; speed: number }>;
}

declare module 'node:path' {
  const path: {
    join(...parts: string[]): string;
    resolve(...parts: string[]): string;
    dirname(file: string): string;
    basename(file: string, suffix?: string): string;
  };
  export default path;
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string;
}

declare module 'node:module' {
  export function createRequire(url: string): (id: string) => unknown;
}

declare module 'node:child_process' {
  export function execFileSync(file: string, args: readonly string[], options: { encoding: 'utf8'; cwd?: string; maxBuffer?: number }): string;
}
