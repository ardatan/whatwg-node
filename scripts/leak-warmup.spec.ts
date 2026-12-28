import { describe, expect, it } from '@jest/globals';
// Load packages that leak suites import into the disposable first isolate.
// Babel 8 + Jest --detectLeaks retains that isolate; see jest-leak-runner.cjs.
import '@whatwg-node/fetch';
import '@whatwg-node/node-fetch';
import '@whatwg-node/server';
import { closeSharedUndiciAgent } from '../packages/node-fetch/src/fetchUndici';
import { getUndici } from '../packages/node-fetch/src/getUndici';

const describeIf = (condition: boolean) => (condition ? describe : describe.skip);

describeIf(Boolean(process.env.LEAK_TEST))('leak-warmup', () => {
  it('warms the first Jest isolate (including optional undici)', async () => {
    const undici = getUndici();
    if (undici) {
      const agent = new undici.Agent({
        connections: 1,
        pipelining: 0,
        keepAliveTimeout: 1,
        keepAliveMaxTimeout: 1,
      }).compose(undici.interceptors.redirect(), undici.interceptors.decompress());
      await agent.destroy();
    }
    await closeSharedUndiciAgent();
    expect(true).toBe(true);
  });
});
