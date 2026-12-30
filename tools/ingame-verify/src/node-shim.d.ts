/**
 * Minimal declarations of the Node API the stand uses.
 *
 * `@types/node` is deliberately not added to the monorepo: npm would hoist it into the root
 * node_modules, and global `process` and `Buffer` would become visible in `packages/engine`,
 * which must stay browser-only. If the stand needs one more Node call, add it here.
 */

interface Buffer {
  readonly length: number;
  toString(encoding?: 'utf8'): string;
  indexOf(value: number, from?: number): number;
  subarray(from: number, to?: number): Buffer;
}

declare const Buffer: { concat(list: readonly Buffer[]): Buffer };

declare namespace NodeJS {
  type ProcessEnv = Record<string, string | undefined>;
  type Platform = 'win32' | 'darwin' | 'linux' | (string & {});
}

declare const process: {
  readonly argv: string[];
  readonly execPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  exitCode?: number;
  // A child process with a message channel (`fork`).
  on(event: 'message', listener: (message: never) => void): void;
  once(event: 'disconnect', listener: () => void): void;
  send?(message: unknown): boolean;
  exit(code?: number): never;
};

declare module 'node:crypto' {
  interface Hash {
    update(data: string): Hash;
    digest(encoding: 'hex'): string;
  }
  export function createHash(algorithm: 'sha256'): Hash;
}

declare module 'node:fs' {
  export function appendFileSync(path: string, data: string): void;
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string): Buffer;
  export function copyFileSync(source: string, destination: string): void;
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function statSync(path: string): { readonly mtimeMs: number; isDirectory(): boolean };
  export function writeFileSync(path: string, data: string | Buffer): void;
  export function createWriteStream(path: string): {
    write(chunk: Buffer | string): boolean;
    end(callback?: () => void): void;
  };
}

declare module 'node:os' {
  export function homedir(): string;
  export function freemem(): number;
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
  export function fileURLToPath(url: string): string;
}

declare module 'node:child_process' {
  type Stdio = 'ignore' | 'pipe' | 'inherit';
  interface Readable {
    on(event: 'data', listener: (chunk: Buffer) => void): void;
  }
  interface ChildProcess {
    readonly stdout: Readable;
    readonly stderr: Readable;
    readonly exitCode: number | null;
    send(message: unknown): boolean;
    once(event: 'message', listener: (message: never) => void): void;
    once(event: 'exit', listener: (code: number | null) => void): void;
    removeAllListeners(event: 'message' | 'exit'): ChildProcess;
    on(event: 'error', listener: (error: Error) => void): void;
    on(event: 'close', listener: (exitCode: number | null) => void): void;
    kill(): boolean;
  }
  export function spawn(command: string, args: readonly string[], options?: { stdio?: Stdio[]; windowsHide?: boolean }): ChildProcess;
  export function fork(modulePath: string, args: readonly string[], options?: { stdio?: Array<Stdio | 'ipc'>; execArgv?: readonly string[]; cwd?: string; windowsHide?: boolean }): ChildProcess;
  export function execFileSync(file: string, args: readonly string[], options: { encoding: 'utf8'; stdio?: Stdio[] }): string;
}
