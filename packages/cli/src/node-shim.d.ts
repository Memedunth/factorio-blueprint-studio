/** The few parts of Node.js this package uses: the repository does not install `@types/node`. */
declare const process: {
  argv: string[];
  exitCode: number | undefined;
  stdin: AsyncIterable<Uint8Array>;
  stdout: { write(text: string): boolean };
  stderr: { write(text: string): boolean };
};

declare module 'node:stream/consumers' {
  export function text(stream: AsyncIterable<Uint8Array>): Promise<string>;
}

declare module 'node:util' {
  interface Option { type: 'string' | 'boolean'; multiple?: boolean; short?: string }
  type Value<O extends Option> = O extends { type: 'boolean' } ? boolean : O extends { multiple: true } ? string[] : string;
  export function parseArgs<const T extends Record<string, Option>>(config: { args: string[]; options: T; allowPositionals?: boolean }):
    { values: { [K in keyof T]?: Value<T[K]> }; positionals: string[] };
}
