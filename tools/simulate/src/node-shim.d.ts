/**
 * Minimal declarations of the Node API this tool uses. `@types/node` is deliberately not added to the monorepo: see
 * `tools/ingame-verify/src/node-shim.d.ts`.
 */
declare const process: {
  readonly argv: string[];
  readonly execPath: string;
  exitCode?: number;
  readonly stderr: { write(text: string): boolean };
};

declare module 'node:fs' {
  export function existsSync(path: string): boolean;
  export function mkdtempSync(prefix: string): string;
  export function readFileSync(path: string | number, encoding: 'utf8'): string;
  export function readFileSync(path: URL): Uint8Array;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function writeFileSync(path: string, data: string): void;
}

declare module 'node:zlib' {
  export function gunzipSync(data: Uint8Array): { toString(encoding: 'utf8'): string };
}

declare module 'node:os' {
  export function tmpdir(): string;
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

declare module 'node:util' {
  interface Option { type: 'string' | 'boolean'; multiple?: boolean; short?: string }
  export function parseArgs(config: { args: string[]; allowPositionals: boolean; options: Record<string, Option> }):
    { values: Record<string, string | boolean | string[] | undefined>; positionals: string[] };
}

declare module 'node:child_process' {
  export function spawnSync(command: string, args: readonly string[], options: { encoding: 'utf8' }): { status: number | null; signal: string | null; stdout: string; stderr: string };
}
