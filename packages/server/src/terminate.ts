const terminateSignals = ['SIGINT', 'SIGTERM'] as const;
type TerminateSignal = (typeof terminateSignals)[number];
type ProcessListener = ((...args: any[]) => any) & { listener?: ProcessListener };

interface TerminateSignalState {
  handler: ProcessListener;
  otherListenerRemoved: boolean;
}

// Shared by every loaded copy of this package, so the copies do not treat each other as foreign
// listeners.
const kRegisterDisposableStack = Symbol.for('@whatwg-node/server/registerDisposableStack');

/**
 * Remembers the first disposal of a stack. `disposed` turns true before the cleanup finishes, and
 * calling `disposeAsync()` again does not wait for that cleanup.
 */
function trackDisposal(stack: AsyncDisposableStack): () => unknown {
  let started = false;
  let disposal: unknown;
  const asyncDispose = Symbol.asyncDispose || Symbol.for('asyncDispose');
  const methods = stack as any;
  for (const key of ['disposeAsync', asyncDispose]) {
    const original = methods[key];
    if (typeof original !== 'function') {
      continue;
    }
    const tracked = function (this: AsyncDisposableStack) {
      if (this !== stack || started) {
        return original.call(this);
      }
      started = true;
      try {
        disposal = original.call(this);
      } catch (error) {
        disposal = Promise.reject(error);
        (disposal as Promise<unknown>).catch(() => {});
        throw error;
      }
      return disposal;
    };
    Object.defineProperty(stack, key, { value: tracked, writable: true, configurable: true });
  }
  return () => {
    if (!started && !stack.disposed) {
      try {
        stack.disposeAsync();
      } catch {}
    }
    return disposal;
  };
}

function createTerminateRegistry(proc: NodeJS.Process) {
  const disposableStacks = new Map<AsyncDisposableStack, () => unknown>();
  let disposal: Promise<unknown> | undefined;

  function disposeAll() {
    const current = Promise.allSettled([...disposableStacks.values()].map(dispose => dispose()));
    // A second signal must wait for the disposal the first one started.
    disposal = disposal ? Promise.all([disposal, current]) : current;
    return disposal;
  }

  async function waitForDisposal() {
    let current = disposeAll();
    while (true) {
      await current;
      // Another signal may have started disposing stacks registered in the meantime.
      if (disposal === current) {
        return;
      }
      current = disposal!;
    }
  }

  proc.once('exit', disposeAll);

  const workerThreads: any = proc.getBuiltinModule?.('node:worker_threads');
  const canReraise =
    typeof proc.listeners === 'function' &&
    typeof proc.rawListeners === 'function' &&
    typeof proc.kill === 'function' &&
    typeof proc.exit === 'function' &&
    workerThreads?.isMainThread !== false;

  if (!canReraise) {
    for (const signal of terminateSignals) {
      proc.once(signal, disposeAll);
    }
  } else {
    const signals = new Map<string | symbol, TerminateSignalState>();
    const isOwn = (state: TerminateSignalState, fn: ProcessListener) =>
      fn === state.handler || fn?.listener === state.handler;
    const hasOtherListener = (signal: TerminateSignal, state: TerminateSignalState) =>
      (proc.listeners(signal) as ProcessListener[]).some(fn => !isOwn(state, fn));

    // A `once` listener that runs before ours is already removed when ours runs.
    function onRemoveListener(event: string | symbol, fn: ProcessListener) {
      const state = signals.get(event);
      if (state && !state.otherListenerRemoved && !isOwn(state, fn)) {
        state.otherListenerRemoved = true;
        queueMicrotask(() => {
          state.otherListenerRemoved = false;
        });
      }
    }

    // Bun does not emit `removeListener`, so ours has to run first there.
    function onNewListener(event: string | symbol, fn: ProcessListener) {
      const state = signals.get(event);
      if (!state || isOwn(state, fn)) {
        return;
      }
      queueMicrotask(() => {
        if (signals.get(event) !== state) {
          return;
        }
        const listeners = proc.rawListeners(event as TerminateSignal) as ProcessListener[];
        if (listeners.length > 1 && !isOwn(state, listeners[0]!)) {
          proc.removeListener(event as TerminateSignal, state.handler);
          proc.prependOnceListener(event as TerminateSignal, state.handler);
        }
      });
    }

    function reraise(signal: TerminateSignal) {
      const exitCode = signal === 'SIGINT' ? 130 : 143;
      // The kernel ignores a default-action signal that PID 1 sends to itself.
      if (proc.pid === 1) {
        proc.exit(exitCode);
        return;
      }
      try {
        proc.kill(proc.pid, signal);
      } catch {
        proc.exit(exitCode);
      }
    }

    proc.on('removeListener', onRemoveListener);
    if (globalThis.Bun) {
      proc.on('newListener', onNewListener);
    }

    // The earliest signal that no other listener handles is raised again.
    const candidates: [TerminateSignal, TerminateSignalState][] = [];
    for (const signal of terminateSignals) {
      const state: TerminateSignalState = {
        otherListenerRemoved: false,
        handler() {
          signals.delete(signal);
          const handledByOther = state.otherListenerRemoved || hasOtherListener(signal, state);
          if (signals.size === 0) {
            proc.removeListener('removeListener', onRemoveListener);
            proc.removeListener('newListener', onNewListener);
          }
          const disposed = waitForDisposal();
          if (handledByOther) {
            return disposed;
          }
          candidates.push([signal, state]);
          if (candidates.length > 1) {
            return disposed;
          }
          return disposed.then(() => {
            const candidate = candidates.find(([name, entry]) => !hasOtherListener(name, entry));
            candidates.length = 0;
            if (candidate) {
              reraise(candidate[0]);
            }
          });
        },
      };
      signals.set(signal, state);
      if (globalThis.Bun) {
        proc.prependOnceListener(signal, state.handler);
      } else {
        proc.once(signal, state.handler);
      }
    }
  }

  return function registerDisposableStack(disposableStack: AsyncDisposableStack) {
    if (!disposableStacks.has(disposableStack)) {
      disposableStacks.set(disposableStack, trackDisposal(disposableStack));
      disposableStack.defer(() => {
        disposableStacks.delete(disposableStack);
      });
    }
  };
}

export function ensureDisposableStackRegisteredForTerminateEvents(
  disposableStack: AsyncDisposableStack,
) {
  if (globalThis.process) {
    const globals = globalThis as {
      [kRegisterDisposableStack]?: ReturnType<typeof createTerminateRegistry>;
    };
    globals[kRegisterDisposableStack] ??= createTerminateRegistry(globalThis.process);
    globals[kRegisterDisposableStack](disposableStack);
  }
}
