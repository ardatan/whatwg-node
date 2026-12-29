import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from '@jest/globals';

const fixture =
  typeof __dirname === 'string'
    ? path.join(__dirname, 'fixtures/terminate-child.mjs')
    : path.resolve(process.cwd(), 'packages/server/test/fixtures/terminate-child.mjs');

const runtimeArgs = globalThis.Deno
  ? ['run', '--allow-all', '--no-check', '--unstable-sloppy-imports']
  : globalThis.Bun
    ? []
    : ['--experimental-strip-types', '--no-warnings'];

function runChild(mode: string, signal: 'SIGINT' | 'SIGTERM' = 'SIGTERM') {
  return new Promise<{ code: number | null; signal: string | null; output: string[] }>(
    (resolve, reject) => {
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      const child = spawn(process.execPath, [...runtimeArgs, fixture, mode, signal], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => {
        stdout += chunk;
      });
      child.stderr.on('data', chunk => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', (code, exitSignal) => {
        if (!stdout && stderr) {
          reject(new Error(stderr));
          return;
        }
        resolve({ code, signal: exitSignal, output: stdout.trim().split('\n') });
      });
    },
  );
}

const describeTerminate = process.platform === 'win32' ? describe.skip : describe;

describeTerminate('disposeOnProcessTerminate', () => {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    it(`ends the process with ${signal} after disposal`, async () => {
      expect(await runChild('plain', signal)).toEqual({
        code: null,
        signal,
        output: ['disposed stack'],
      });
    });
  }

  for (const mode of [
    'dispose-fails',
    'already-disposed',
    'in-flight',
    'in-flight-symbol',
    'removed-earlier',
    'second-signal',
  ]) {
    it(`ends the process after disposal (${mode})`, async () => {
      const result = await runChild(mode);
      expect(result.code).toBeNull();
      expect(result.signal).toBe('SIGTERM');
      expect(result.output).toEqual(['disposed stack']);
    });
  }

  for (const mode of [
    'once-before',
    'once-after',
    'on-before',
    'prepend-once-after',
    'added-during-disposal',
  ]) {
    it(`leaves the exit to another listener (${mode})`, async () => {
      const result = await runChild(mode);
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.output).toContain('disposed stack');
      expect(result.output.at(-1)).toBe('app done');
    });
  }

  it('waits for a stack that a later signal started disposing', async () => {
    expect(await runChild('late-stack')).toEqual({
      code: null,
      signal: 'SIGTERM',
      output: ['disposed stack', 'disposed late'],
    });
  });

  it('disposes a stack registered during a single-signal shutdown', async () => {
    expect(await runChild('late-stack-single-signal')).toEqual({
      code: null,
      signal: 'SIGTERM',
      output: ['disposed stack', 'disposed late'],
    });
  });

  for (const mode of ['ponyfill-disposal', 'overlapping-disposal']) {
    it(`waits for every disposal call on a ponyfill-like stack (${mode})`, async () => {
      expect(await runChild(mode)).toEqual({
        code: null,
        signal: 'SIGTERM',
        output: ['disposed B', 'disposed A'],
      });
    });
  }

  it('shares one handler between copies of the package', async () => {
    const result = await runChild('duplicate-copy');
    expect(result.signal).toBe('SIGTERM');
    expect(result.output.sort()).toEqual(['disposed copy', 'disposed stack']);
  });

  // Deno does not allow redefining `process.pid`.
  (globalThis.Deno ? it.skip : it)(
    'exits with the signal status when the process is PID 1',
    async () => {
      expect(await runChild('pid-1', 'SIGINT')).toEqual({
        code: 130,
        signal: null,
        output: ['disposed stack'],
      });
    },
  );

  it('exits with the signal status when the signal cannot be raised', async () => {
    expect(await runChild('kill-fails')).toEqual({
      code: 143,
      signal: null,
      output: ['disposed stack'],
    });
  });

  it('disposes on exit without raising a signal', async () => {
    expect(await runChild('exit')).toEqual({
      code: 0,
      signal: null,
      output: ['exit disposal'],
    });
  });
});
