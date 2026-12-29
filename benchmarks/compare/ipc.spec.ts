import { once } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from '@jest/globals';
import { Child, stopAll } from './ipc.ts';

const fixture = pathToFileURL(join(__dirname, 'fixtures/child.mjs'));

async function start() {
  const child = new Child(fixture, []);
  await child.receive();
  return child;
}

async function crash(child: Child) {
  const exit = once(child.process, 'exit');
  child.process.send('exit');
  await exit;
}

// The benchmark only runs on Node.
const describeNode = process.versions['bun'] ? describe.skip : describe;

describeNode('benchmark child process', () => {
  it('passes the given environment to the child', async () => {
    const child = new Child(fixture, [], { BENCH_TEST_ENV: 'set' });
    await child.receive();
    expect(await child.request<string>('env' as never)).toBe('set');
    await child.stop();
  });

  it('stops a running child without an error', async () => {
    const child = await start();
    await child.stop();
    expect(child.process.signalCode).toBe('SIGKILL');
  });

  it('reports a child that ended by itself before it was stopped', async () => {
    const child = await start();
    await crash(child);
    await expect(child.stop()).rejects.toThrow('child.mjs exited early (7)');
  });

  it('reports a child that was ended by another signal', async () => {
    const child = await start();
    child.process.kill('SIGTERM');
    await once(child.process, 'exit');
    await expect(child.stop()).rejects.toThrow('exited early (SIGTERM)');
  });

  it('rejects a pending and a later request when the child ends', async () => {
    const child = await start();
    await expect(child.request('exit' as never)).rejects.toThrow('exited early (7)');
    await expect(child.request({})).rejects.toThrow('exited early (7)');
  });

  it('stops the other children when one of them crashed', async () => {
    const [first, second] = [await start(), await start()];
    await crash(first);
    await expect(stopAll([first, second])).rejects.toThrow('exited early (7)');
    expect(second.process.signalCode).toBe('SIGKILL');
  });
});
