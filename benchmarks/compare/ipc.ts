import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

/** One request/response at a time is enough: only one contender is ever active. */
export class Child {
  readonly process: ChildProcess;
  private readonly description: string;
  private readonly exit: Promise<[code: number | null, signal: NodeJS.Signals | null]>;
  private readonly exited: Promise<never>;

  constructor(module: URL, args: string[], env: Record<string, string> = {}) {
    this.description = [basename(module.pathname), ...args].join(' ');
    this.process = fork(fileURLToPath(module), args, {
      execArgv: ['--no-warnings'],
      env: { ...process.env, NODE_ENV: 'production', ...env },
    });
    this.exit = once(this.process, 'exit') as typeof this.exit;
    this.exited = this.exit.then(([code, signal]) => {
      throw this.earlyExit(code, signal);
    });
    // stop() ends the child too. Only a pending receive() has to see the rejection.
    this.exited.catch(() => {});
  }

  private earlyExit(code: number | null, signal: NodeJS.Signals | null) {
    return new Error(`${this.description} exited early (${code ?? signal})`);
  }

  async receive<T>(): Promise<T> {
    const message = await Promise.race([
      new Promise<T | { error: string }>(resolve => {
        this.process.once('message', value => resolve(value as T));
      }),
      this.exited,
    ]);
    if (message && typeof message === 'object' && 'error' in message) {
      throw new Error(message.error);
    }
    return message as T;
  }

  request<T>(message: object): Promise<T> {
    if (!this.process.connected) {
      return this.exited;
    }
    const response = this.receive<T>();
    this.process.send(message);
    return response;
  }

  /**
   * End the child. Rejects when it had already ended by itself, because a child can crash
   * after its last request, when nothing else would notice.
   */
  async stop(): Promise<void> {
    const alreadyExited = this.process.exitCode != null || this.process.signalCode != null;
    this.process.kill('SIGKILL');
    const [code, signal] = await this.exit;
    // The exit may also have happened just before the kill, without being reported yet.
    if (alreadyExited || signal !== 'SIGKILL') {
      throw this.earlyExit(code, signal);
    }
  }
}

/** Stop every child, also when one of them turns out to have crashed. */
export async function stopAll(children: Child[]): Promise<void> {
  const results = await Promise.allSettled(children.map(child => child.stop()));
  const crash = results.find(result => result.status === 'rejected');
  if (crash) {
    throw crash.reason;
  }
}

/** Tell the parent that this child is ready, and do not outlive the parent. */
export function announce(message: object) {
  process.once('disconnect', () => process.exit());
  process.send!(message);
}

/** Serve `handler` for messages from the parent, reporting a throw instead of hanging it. */
export function onRequest<T>(handler: (message: T) => unknown) {
  process.on('message', async message => {
    try {
      process.send!((await handler(message as T)) ?? {});
    } catch (error) {
      process.send!({
        error: error instanceof Error ? (error.stack ?? error.message) : `${error}`,
      });
    }
  });
}
