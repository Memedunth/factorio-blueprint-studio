/**
 * The few Node calls of this tool. `@types/node` is left out of the repository on purpose
 * (see `tools/ingame-verify/src/node-shim.d.ts`).
 */

declare const process: {
  readonly argv: string[];
  readonly env: Record<string, string | undefined>;
  readonly pid: number;
  readonly execPath: string;
  exitCode?: number;
};

declare module 'node:fs' {
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function readFileSync(path: string): Uint8Array;
  export function writeFileSync(path: string, data: string | Uint8Array): void;
}

declare module 'node:os' {
  export function availableParallelism(): number;
}

declare module 'node:path' {
  const path: {
    join(...parts: string[]): string;
    resolve(...parts: string[]): string;
    dirname(file: string): string;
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
}

declare module 'node:child_process' {
  interface ChildProcess {
    on(event: 'error', listener: (error: Error) => void): void;
    on(event: 'close', listener: (exitCode: number | null) => void): void;
  }
  export function spawn(command: string, args: readonly string[], options?: { stdio?: Array<'ignore' | 'pipe' | 'inherit'> }): ChildProcess;
  export function execFileSync(file: string, args: readonly string[], options: { cwd?: string; encoding: 'utf8' }): string;
}
