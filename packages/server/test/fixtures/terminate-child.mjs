import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, signal] = process.argv.slice(2);
const source = new URL('../../src/terminate.ts', import.meta.url);
const { ensureDisposableStackRegisteredForTerminateEvents: register } = await import(source.href);

const log = message => writeFileSync(1, `${message}\n`);

const asyncDispose = Symbol.asyncDispose || Symbol.for('asyncDispose');

// Behaves like the native AsyncDisposableStack on runtimes that do not have it.
class FallbackStack {
  disposed = false;
  deferred = [];
  defer(fn) {
    this.deferred.push(fn);
  }
  async disposeAsync() {
    if (this.disposed) return;
    this.disposed = true;
    let error;
    while (this.deferred.length) {
      try {
        await this.deferred.pop()();
      } catch (err) {
        error ??= err;
      }
    }
    if (error) throw error;
  }
  [asyncDispose]() {
    return this.disposeAsync();
  }
}

function createStack(name, delay = 20) {
  const stack = new (globalThis.AsyncDisposableStack || FallbackStack)();
  register(stack);
  stack.defer(async () => {
    if (mode === 'exit') {
      log('exit disposal');
      return;
    }
    if (mode === 'second-signal' && name === 'stack') {
      setTimeout(() => process.kill(process.pid, 'SIGINT'), 10);
    }
    if (mode === 'late-stack' && name === 'stack') {
      createStack('late', 250);
      setTimeout(() => process.kill(process.pid, 'SIGINT'), 10);
    }
    if (mode === 'late-stack-single-signal' && name === 'stack') {
      createStack('late', 50);
    }
    await new Promise(resolve => setTimeout(resolve, delay));
    log(`disposed ${name}`);
    if (mode === 'dispose-fails') {
      throw new Error('disposal failed');
    }
  });
  return stack;
}

function appHandler() {
  log('app handled');
  setTimeout(() => {
    log('app done');
    process.exit(0);
  }, 150);
}

if (mode === 'once-before') process.once(signal, appHandler);
if (mode === 'on-before') process.on(signal, appHandler);

// Behaves like the ponyfill, where overlapping calls run the remaining callbacks side by side.
class PonyfillLikeStack {
  callbacks = [];
  get disposed() {
    return this.callbacks.length === 0;
  }
  defer(fn) {
    this.callbacks.push(fn);
  }
  disposeAsync() {
    return this[asyncDispose]();
  }
  async [asyncDispose]() {
    while (this.callbacks.length) {
      await this.callbacks.pop()();
    }
  }
}

function createPonyfillLikeStack() {
  const stack = new PonyfillLikeStack();
  register(stack);
  stack.defer(async () => {
    await new Promise(resolve => setTimeout(resolve, 120));
    log('disposed A');
  });
  stack.defer(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    log('disposed B');
  });
  stack.disposeAsync();
  if (mode === 'overlapping-disposal') stack.disposeAsync();
  return stack;
}

const inFlight = mode === 'in-flight' || mode === 'in-flight-symbol';
const stack =
  mode === 'overlapping-disposal' || mode === 'ponyfill-disposal'
    ? createPonyfillLikeStack()
    : createStack(
        'stack',
        mode === 'second-signal' || mode === 'late-stack' || inFlight ? 100 : 20,
      );

if (mode === 'once-after') process.once(signal, appHandler);
if (mode === 'prepend-once-after') process.prependOnceListener(signal, appHandler);
if (mode === 'added-during-disposal') {
  stack.defer(() => {
    process.on(signal, appHandler);
    setTimeout(appHandler, 100);
  });
}
if (mode === 'removed-earlier') {
  process.on(signal, appHandler);
  process.removeListener(signal, appHandler);
}
if (mode === 'already-disposed') {
  await stack.disposeAsync();
}
if (mode === 'duplicate-copy') {
  const dir = mkdtempSync(join(tmpdir(), 'terminate-copy-'));
  const copy = join(dir, 'terminate.mts');
  writeFileSync(copy, readFileSync(source));
  const other = await import(pathToFileURL(copy).href);
  rmSync(dir, { recursive: true, force: true });
  const copyStack = new (globalThis.AsyncDisposableStack || FallbackStack)();
  other.ensureDisposableStackRegisteredForTerminateEvents(copyStack);
  copyStack.defer(() => log('disposed copy'));
}
if (mode === 'pid-1') {
  Object.defineProperty(process, 'pid', { value: 1, configurable: true });
  process.kill = () => log('kill called');
}
if (mode === 'kill-fails') {
  process.kill = () => {
    throw new Error('kill failed');
  };
}

if (mode === 'exit') {
  process.kill = () => log('kill called');
  process.exit(0);
}

// Keeps the process alive, like a listening server.
setTimeout(() => {
  log('still running');
  process.exit(99);
}, 5000);

if (mode === 'in-flight') stack.disposeAsync();
if (mode === 'in-flight-symbol') stack[asyncDispose]();

setTimeout(() => {
  if (mode === 'pid-1' || mode === 'kill-fails') {
    process.emit(signal, signal);
  } else {
    process.kill(process.pid, signal);
  }
}, 10);
