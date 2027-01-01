import { parentPort, Worker } from 'node:worker_threads';
import type { ToolResult } from './protocol.js';
import { runTool, toolError } from './tools.js';

interface Task { name: string; args: Record<string, unknown> }

/** The body of the thread: one task, one answer. */
export function runToolThread(): void {
  parentPort!.on('message', (message) => {
    const { name, args } = message as Task;
    void runTool(name, args).then((result) => parentPort!.postMessage(result));
  });
}

/** Generation is synchronous and has no limit of its own. */
const timeLimitMinutes = 5;

/**
 * Runs tools one after another in a thread of their own, so the server answers while a factory is being built, a request can be
 * cancelled, and a request that runs out of memory does not end the server. What the thread prints goes to stderr.
 */
export class ToolThread {
  private worker: Worker | undefined;
  private last: Promise<unknown> = Promise.resolve();
  /** Answers the running task. */
  private finish: ((result: ToolResult) => void) | undefined;

  constructor(private readonly entry: URL) {}

  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const result = this.last.then(() => signal.aborted ? toolError('Cancelled.') : this.run({ name, args }, signal));
    this.last = result.catch(() => undefined);
    return result;
  }

  /** Ends the thread together with its task; the next call starts a new one. */
  stop(reason = 'Cancelled.'): void {
    const { worker, finish } = this;
    this.worker = undefined;
    void worker?.terminate();
    finish?.(toolError(reason));
  }

  private start(): Worker {
    const worker = new Worker(this.entry, { stdout: true, stderr: true });
    worker.stdout.pipe(process.stderr, { end: false });
    worker.stderr.pipe(process.stderr, { end: false });
    const failed = (reason: string) => {
      if (this.worker === worker) this.stop(reason);
    };
    worker.on('message', (result) => {
      if (this.worker === worker) this.finish?.(result as ToolResult);
    });
    worker.on('error', ({ message }) => failed(`The tool stopped: ${message}`));
    worker.on('exit', () => failed('The tool stopped unexpectedly.'));
    return worker;
  }

  private run(task: Task, signal: AbortSignal): Promise<ToolResult> {
    return new Promise((resolve) => {
      const cancel = () => this.stop();
      const timer = setTimeout(() => this.stop(`Stopped after ${timeLimitMinutes} minutes: ask for a lower rate, fewer targets or one page of a book.`), timeLimitMinutes * 60_000);
      this.finish = (result) => {
        this.finish = undefined;
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        resolve(result);
      };
      signal.addEventListener('abort', cancel);
      this.worker ??= this.start();
      this.worker.postMessage(task);
    });
  }
}
