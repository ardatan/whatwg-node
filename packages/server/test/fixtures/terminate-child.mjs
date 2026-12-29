import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, signal] = process.argv.slice(2);
const source = new URL('../../src/terminate.ts', import.meta.url);
const { ensureDisposableStackRegisteredForTerminateEvents: register } = await import(source.href);

const log = message => writeFileSync(1, `${message}\n`);

function createStack(name, delay = 20) {
  const deferred = [];
  return {
    disposed: false,
    defer(fn) {
      deferred.push(fn);
    },
    async disposeAsync() {
      this.disposed = true;
      if (mode === 'second-signal' && name === 'stack') {
        setTimeout(() => process.kill(process.pid, 'SIGINT'), 10);
      }
      await new Promise(resolve => setTimeout(resolve, delay));
      for (const fn of deferred.reverse()) {
        await fn();
      }
      log(`disposed ${name}`);
      if (mode === 'dispose-fails') {
        throw new Error('disposal failed');
      }
    },
  };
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

const stack = createStack('stack', mode === 'second-signal' ? 100 : 20);
register(stack);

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
  other.ensureDisposableStackRegisteredForTerminateEvents(createStack('copy'));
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
  stack.disposeAsync = () => {
    log('exit disposal');
    return Promise.resolve();
  };
  process.kill = () => log('kill called');
  process.exit(0);
}

// Keeps the process alive, like a listening server.
setTimeout(() => {
  log('still running');
  process.exit(99);
}, 5000);

setTimeout(() => {
  if (mode === 'pid-1' || mode === 'kill-fails') {
    process.emit(signal, signal);
  } else {
    process.kill(process.pid, signal);
  }
}, 10);
