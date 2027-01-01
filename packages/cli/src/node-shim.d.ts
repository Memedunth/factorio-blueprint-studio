/** The few parts of Node.js this package uses: the repository does not install `@types/node`. */
interface OutputStream {
  write(text: string): boolean;
  on(event: 'error', listener: (error: Error) => void): void;
}

declare const process: {
  argv: string[];
  exitCode: number | undefined;
  stdin: AsyncIterable<Uint8Array>;
  stdout: OutputStream;
  stderr: OutputStream;
  exit(code: number): never;
};

declare module 'node:stream/consumers' {
  export function text(stream: AsyncIterable<Uint8Array>): Promise<string>;
}

declare module 'node:fs' {
  export function readFileSync(path: string | URL, encoding: 'utf8'): string;
  export function writeFileSync(path: string, text: string, options: { flag: 'wx' }): void;
  export function statSync(path: string): { isFile(): boolean; isDirectory(): boolean; size: number };
}

declare module 'node:path' {
  export function isAbsolute(path: string): boolean;
  export function dirname(path: string): string;
}

declare module 'node:worker_threads' {
  interface Port {
    postMessage(message: unknown): void;
    on(event: 'message', listener: (message: unknown) => void): void;
  }
  export const isMainThread: boolean;
  export const parentPort: Port | null;
  export class Worker implements Port {
    constructor(file: URL, options: { stdout: boolean; stderr: boolean });
    readonly stdout: AsyncIterable<Uint8Array> & { pipe(to: OutputStream, options: { end: boolean }): void };
    readonly stderr: Worker['stdout'];
    postMessage(message: unknown): void;
    on(event: 'message', listener: (message: unknown) => void): void;
    on(event: 'error', listener: (error: Error) => void): void;
    on(event: 'exit', listener: () => void): void;
    terminate(): Promise<number>;
  }
}

declare module 'node:util' {
  interface Option { type: 'string' | 'boolean'; multiple?: boolean; short?: string }
  type Value<O extends Option> = O extends { type: 'boolean' } ? boolean : O extends { multiple: true } ? string[] : string;
  export function parseArgs<const T extends Record<string, Option>>(config: { args: string[]; options: T; allowPositionals?: boolean }):
    { values: { [K in keyof T]?: Value<T[K]> }; positionals: string[] };
}
