/**
 * Minimal Node API declarations for the foundry oracle (as in `tools/cell-synth`): `@types/node` is deliberately not
 * added to the monorepo, so that global `process` and `Buffer` do not become visible in `packages/engine`.
 */

declare const process: {
  readonly argv: string[];
  exit(code?: number): never;
  exitCode?: number;
  readonly stdout: { write(text: string): boolean };
  readonly stderr: { write(text: string): boolean };
  readonly stdin: { setEncoding(encoding: 'utf8'): void; on(event: 'data', listener: (chunk: string) => void): void; on(event: 'end', listener: () => void): void };
};

declare module 'node:fs' {
  export function existsSync(path: string): boolean;
  export function readdirSync(path: string): string[];
  export function readFileSync(path: string, encoding: 'utf8'): string;
}

declare module 'node:path' {
  const path: {
    join(...parts: string[]): string;
    resolve(...parts: string[]): string;
    dirname(file: string): string;
    relative(from: string, to: string): string;
    basename(file: string): string;
  };
  export default path;
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string;
}
