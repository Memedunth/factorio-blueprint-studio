/**
 * Minimal declarations of the Node API that other tools lack. `@types/node` is deliberately not added to the monorepo
 * (see `tools/ingame-verify/src/node-shim.d.ts`).
 */

interface Buffer {
  toString(encoding?: 'utf8'): string;
}

declare const process: {
  readonly argv: string[];
  readonly pid: number;
  /** Path to the Node executable (gate processes). */
  readonly execPath: string;
  exitCode?: number;
  kill(pid: number, signal: 0): boolean;
  /** `maxRSS` — peak process memory over its lifetime, KiB. */
  resourceUsage(): { maxRSS: number };
};

declare module 'node:fs' {
  export function closeSync(handle: number): void;
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function openSync(path: string, flags: 'wx'): number;
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function readFileSync(path: string): Uint8Array;
  export function readdirSync(path: string): string[];
  export function statSync(path: string): { isDirectory(): boolean };
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function writeFileSync(path: string, data: string | Uint8Array): void;
  export function appendFileSync(path: string, data: string): void;
  export function writeSync(handle: number, text: string): number;
}

declare module 'node:crypto' {
  export function createHash(algorithm: 'sha256'): { update(data: string): { digest(encoding: 'hex'): string } };
}

declare module 'node:os' {
  export const constants: { priority: { PRIORITY_LOW: number } };
  export function freemem(): number;
  export function setPriority(priority: number): void;
}

declare module 'node:path' {
  const path: {
    join(...parts: string[]): string;
    resolve(...parts: string[]): string;
    dirname(file: string): string;
    basename(file: string): string;
  };
  export default path;
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string;
}

declare module 'node:module' {
  export function createRequire(url: string): (id: string) => unknown;
}

declare module 'node:zlib' {
  export function gzipSync(data: Uint8Array, options?: { level?: number }): Uint8Array;
  export function gunzipSync(data: Uint8Array): Uint8Array;
}

declare module 'node:child_process' {
  type Stdio = 'ignore' | 'pipe' | 'inherit';
  interface Readable {
    on(event: 'data', listener: (chunk: Buffer) => void): void;
  }
  interface ChildProcess {
    readonly stdout: Readable;
    readonly stderr: Readable;
    on(event: 'close', listener: (exitCode: number | null) => void): void;
    kill(): boolean;
  }
  export function spawn(command: string, args: readonly string[], options?: { cwd?: string; stdio?: Stdio[] }): ChildProcess;
  export function execFileSync(file: string, args: readonly string[], options: { cwd?: string; encoding: 'utf8' }): string;
}
