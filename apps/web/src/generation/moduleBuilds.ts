import type { ModuleBuild, ModuleBuilds } from '@fbs/engine';
import type { PlannerId } from './planner';
import type { ModuleAnswer, ModuleSign, ModuleWish } from './workerProtocol';

/** This long without signs of life and the engine builds itself a module that had already sent them. Fractions of a second pass between kernel calls. */
const SILENCE_LIMIT_MS = 60_000;

/** The same for a module that sent only one sign or none: without Rust kernels a Worker stays silent to the very end. */
const QUIET_LIMIT_MS = 180_000;

interface Expected {
  promise: Promise<ModuleBuild | undefined>;
  settle: (build: ModuleBuild | undefined) => void;
  ready?: true;
  /** When the last sign of life came and whether it was not the first. */
  sign?: number;
  beats?: true;
}

/**
 * The `ModuleBuilds` port in the generation Worker: wishes go to the page, which hands them to separate Workers
 * (`ModulePool`) and returns ready modules. A wish is sent before the synchronous work of the ladder, so modules are built
 * during it; answers wait in the message queue until the engine asks for them. Outside a request (no `post`) the port is
 * empty: the engine builds the module. Waiting has a limit: the engine builds itself a module whose Worker sends no signs of
 * life for long. The result is the same whoever finishes.
 */
export class RemoteModuleBuilds {
  /** Where to send the wishes of the current request. */
  post: ((wish: ModuleWish) => void) | undefined;
  private rung = 0;
  private readonly answers = new Map<number, Expected>();
  /** The last sign of life of any module Worker. */
  private lastSign = 0;
  /** All Workers went silent: until the end of the rung the engine builds modules itself instead of waiting for each one. */
  private deserted = false;

  port(planner: PlannerId): ModuleBuilds {
    return {
      expect: (intent, copies) => {
        if (!this.post || this.deserted) return;
        for (const count of copies) {
          if (this.answers.has(count)) continue;
          let settle!: (build: ModuleBuild | undefined) => void;
          const promise = new Promise<ModuleBuild | undefined>((resolve) => { settle = resolve; });
          this.answers.set(count, { promise, settle });
        }
        // The first module is already here: the engine takes it and at once sends a more precise wish.
        if (!this.answers.get(copies[0]!)?.ready) this.post({ rung: this.rung, intent, planner, copies });
      },
      take: async (_intent, copies) => this.wait(copies),
      release: () => {
        const { rung } = this;
        this.rung += 1;
        this.deserted = false;
        this.answers.clear();
        this.post?.({ rung, released: true });
      }
    };
  }

  receive({ rung, copies, build }: ModuleAnswer): void {
    const answer = rung === this.rung ? this.answers.get(copies) : undefined;
    if (!answer) return;
    this.lastSign = performance.now();
    answer.ready = true;
    answer.settle(build);
  }

  alive({ rung, copies }: ModuleSign): void {
    const answer = rung === this.rung ? this.answers.get(copies) : undefined;
    if (!answer) return;
    this.lastSign = performance.now();
    if (answer.sign !== undefined) answer.beats = true;
    answer.sign = this.lastSign;
  }

  /** A message could not be read and its sender is unknown: the engine does not wait for modules that are not there yet. */
  lost(): void {
    for (const answer of this.answers.values()) if (!answer.ready) answer.settle(undefined);
  }

  private desert(): void {
    this.deserted = true;
    this.lost();
  }

  private wait(copies: number): Promise<ModuleBuild | undefined> | undefined {
    const answer = this.answers.get(copies);
    if (!answer || answer.ready) return answer?.promise;
    // The engine has just worked synchronously, so the signs in the queue are not read yet: the countdown starts here.
    const asked = performance.now();
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const check = () => {
        // A module still in the queue waits for others: as long as at least one Worker is alive, the queue moves.
        const sign = answer.sign ?? this.lastSign;
        const left = Math.max(asked, sign) + (answer.beats ? SILENCE_LIMIT_MS : QUIET_LIMIT_MS) - performance.now();
        if (left > 0) {
          timer = setTimeout(check, left);
          return;
        }
        console.warn(`The worker of the module at 1/${copies} went silent, the module is built here`);
        if (this.lastSign <= Math.max(asked, sign)) this.desert();
        resolve(undefined);
      };
      check();
      void answer.promise.then((build) => {
        clearTimeout(timer);
        resolve(build);
      });
    });
  }
}
