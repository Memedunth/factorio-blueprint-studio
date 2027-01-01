// Node-only bindings. The engine project never sees these declarations.
declare module 'node:fs' {
  export function existsSync(path: string): boolean;
}

declare module 'node:module' {
  export function createRequire(url: string): (id: string) => unknown;
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string;
}

declare const process: { env: Record<string, string | undefined> };
