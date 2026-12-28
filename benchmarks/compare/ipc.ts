import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

/** One request/response at a time is enough: only one contender is ever active. */
export class Child {
  readonly process: ChildProcess;
  private readonly exited: Promise<never>;

  constructor(module: string, args: string[]) {
    this.process = fork(fileURLToPath(new URL(module, import.meta.url)), args, {
      execArgv: ['--no-warnings'],
      env: { ...process.env, NODE_ENV: 'production' },
    });
    this.exited = once(this.process, 'exit').then(([code, signal]) => {
      throw new Error(`${module} ${args.join(' ')} exited early (${code ?? signal})`);
    });
    // stop() ends the child too. Only a pending receive() has to see the rejection.
    this.exited.catch(() => {});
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

  async stop() {
    if (this.process.exitCode == null && this.process.signalCode == null) {
      this.process.kill('SIGKILL');
      await once(this.process, 'exit');
    }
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
