import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { announce, onRequest } from '../ipc.ts';
import { loadBuilt } from '../load.ts';
import { serverScenarios, type ServerImplementation, type ServerScenario } from './scenarios.ts';

const [contender, scenarioId, root] = process.argv.slice(2) as [string, string, string];
const scenario = serverScenarios[scenarioId]!;
const hostname = '127.0.0.1';

// Declared here because the module is loaded by path, and its source does not build
// with the type stripping rules this package is checked with.
interface ServerModule {
  createServerAdapter(handler: ReturnType<ServerScenario['createHandler']>): RequestListener;
}

async function listenSrvx(): Promise<number> {
  const { serve, FastResponse } = await import('srvx');
  const server = serve({
    port: 0,
    hostname,
    silent: true,
    // FastResponse is what the srvx docs recommend for Node.
    fetch: scenario.createHandler({ Response: FastResponse, ReadableStream }),
  });
  await server.ready();
  return Number(new URL(server.url!).port);
}

async function listenWhatwgNode(): Promise<number> {
  const { createServerAdapter } = await loadBuilt<ServerModule>(
    root,
    'packages/server/dist/esm/index.js',
  );
  const api = await loadBuilt<ServerImplementation>(root, 'packages/fetch/dist/node-ponyfill.js');
  const server = createServer(createServerAdapter(scenario.createHandler(api)));
  await new Promise<void>(resolve => server.listen(0, hostname, resolve));
  return (server.address() as AddressInfo).port;
}

const port = await (contender === 'srvx' ? listenSrvx() : listenWhatwgNode());

onRequest(() => process.cpuUsage());

announce({ port });
