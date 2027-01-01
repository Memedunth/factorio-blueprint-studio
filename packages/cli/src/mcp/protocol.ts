/**
 * The Model Context Protocol (https://modelcontextprotocol.io) for a server that has only tools: JSON-RPC 2.0 messages in, answers
 * out. It knows nothing of streams and threads. Written by hand because the official package is many times larger than this
 * part of the protocol.
 */

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: object;
  annotations: object;
}

/** Runs a tool. It answers a failure of the tool with `isError` and does not reject. */
export type CallTool = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>;

export interface ProtocolOptions {
  version: string;
  instructions: string;
  tools: readonly Tool[];
  callTool: CallTool;
}

/** Revisions that begin with `initialize`, the newest first. */
const handshakeVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
/** Revisions without a handshake: every request names its version in `_meta`, and `server/discover` lists them. */
const statelessVersions = ['2026-07-28'];
const metaKey = (name: string) => `io.modelcontextprotocol/${name}`;

const errors = { parse: -32700, request: -32600, method: -32601, params: -32602, internal: -32603, version: -32022 } as const;

class ProtocolError extends Error {
  constructor(readonly code: number, message: string, readonly data?: object) {
    super(message);
  }
}

type Json = Record<string, unknown>;
type Id = string | number;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is Id => typeof value === 'string' || typeof value === 'number';

const failure = (id: Id | null, code: number, message: string, data?: object): Json =>
  ({ jsonrpc: '2.0', id, error: { code, message, ...(data && { data }) } });

export class McpProtocol {
  private readonly running = new Map<Id, AbortController>();

  constructor(private readonly options: ProtocolOptions) {}

  /** The answer to one line of input as a line, or nothing: notifications and cancelled requests have no answer. */
  async answer(line: string): Promise<string | undefined> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return JSON.stringify(failure(null, errors.parse, 'Parse error: a message is one line of JSON'));
    }
    // Revision 2025-03-26 allows batches.
    if (Array.isArray(message) && message.length) {
      const answers = (await Promise.all(message.map((one) => this.handle(one)))).filter((answer) => answer !== undefined);
      return answers.length ? JSON.stringify(answers) : undefined;
    }
    const answer = await this.handle(message);
    return answer && JSON.stringify(answer);
  }

  /** The answer to a line that was too long to keep. */
  tooLong(): string {
    return JSON.stringify(failure(null, errors.request, 'Invalid request: the message is too long'));
  }

  /** Stops every running tool: the client is gone. */
  close(): void {
    for (const controller of this.running.values()) controller.abort();
  }

  private async handle(message: unknown): Promise<Json | undefined> {
    if (!isObject(message) || message.jsonrpc !== '2.0') return failure(null, errors.request, 'Invalid request: not a JSON-RPC 2.0 message');
    const { id, method, params = {} } = message;
    // An answer to a request: this server sends none.
    if (method === undefined && ('result' in message || 'error' in message)) return undefined;
    if (typeof method !== 'string') return failure(isId(id) ? id : null, errors.request, 'Invalid request: no method');
    if (!('id' in message)) {
      if (method === 'notifications/cancelled' && isObject(params) && isId(params.requestId)) this.running.get(params.requestId)?.abort();
      return undefined;
    }
    if (!isId(id)) return failure(null, errors.request, 'Invalid request: the id must be a string or a number');
    if (this.running.has(id)) return failure(id, errors.request, 'Invalid request: a request with this id is still running');

    const controller = new AbortController();
    this.running.set(id, controller);
    try {
      if (!isObject(params)) throw new ProtocolError(errors.params, 'Invalid params: an object is expected');
      const stateless = this.isStateless(params);
      const result = await this.resultOf(method, params, controller.signal);
      if (controller.signal.aborted) return undefined;
      return { jsonrpc: '2.0', id, result: stateless ? this.complete(method, result) : result };
    } catch (error) {
      if (error instanceof ProtocolError) return failure(id, error.code, error.message, error.data);
      return failure(id, errors.internal, `Internal error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running.delete(id);
    }
  }

  private isStateless({ _meta: meta }: Json): boolean {
    const requested = isObject(meta) ? meta[metaKey('protocolVersion')] : undefined;
    if (requested === undefined || handshakeVersions.includes(requested as string)) return false;
    if (statelessVersions.includes(requested as string)) return true;
    throw new ProtocolError(errors.version, `Unsupported protocol version: ${String(requested)}`, { supported: statelessVersions, requested });
  }

  /** What revisions without a handshake add to every result. */
  private complete(method: string, result: object): object {
    return {
      ...result, resultType: 'complete', _meta: { [metaKey('serverInfo')]: this.serverInfo },
      // The tools change only with the version of the package.
      ...((method === 'tools/list' || method === 'server/discover') && { ttlMs: 3_600_000, cacheScope: 'public' })
    };
  }

  private get serverInfo() {
    return { name: 'factorio-blueprint-studio', title: 'Factorio Blueprint Studio', version: this.options.version };
  }

  private async resultOf(method: string, params: Json, signal: AbortSignal): Promise<object> {
    const { instructions, tools, callTool } = this.options;
    const capabilities = { tools: {} };
    switch (method) {
      case 'initialize': {
        const { protocolVersion } = params;
        if (typeof protocolVersion !== 'string') throw new ProtocolError(errors.params, 'Invalid params: protocolVersion is missing');
        // A client with another version gets ours and decides itself whether it can go on.
        const agreed = handshakeVersions.includes(protocolVersion) ? protocolVersion : handshakeVersions[0]!;
        return { protocolVersion: agreed, capabilities, serverInfo: this.serverInfo, instructions };
      }
      case 'server/discover':
        return { supportedVersions: statelessVersions, capabilities, instructions };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools };
      case 'tools/call': {
        const { name, arguments: args = {} } = params;
        if (!tools.some((tool) => tool.name === name)) {
          throw new ProtocolError(errors.params, `Unknown tool: ${String(name)}. Known: ${tools.map((tool) => tool.name).join(', ')}`);
        }
        if (!isObject(args)) throw new ProtocolError(errors.params, 'Invalid params: arguments must be an object');
        return callTool(name as string, args, signal);
      }
      default:
        throw new ProtocolError(errors.method, `Method not found: ${method}`);
    }
  }
}
