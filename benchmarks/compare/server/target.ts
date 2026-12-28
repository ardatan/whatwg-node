import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TemplatedApp } from 'uWebSockets.js';
import { announce, onRequest } from '../ipc.ts';
import { loadBuilt } from '../load.ts';
import { serverScenarios, type ServerImplementation, type ServerScenario } from './scenarios.ts';

export type ServerKind = 'node' | 'srvx' | 'uws';

const [kind, scenarioId, root] = process.argv.slice(2) as [ServerKind, string, string];
const scenario = serverScenarios[scenarioId]!;
const hostname = '127.0.0.1';

// Declared here because the module is loaded by path, and its source does not build
// with the type stripping rules this package is checked with.
interface ServerModule {
  createServerAdapter(
    handler: ReturnType<ServerScenario['createHandler']>,
  ): RequestListener & Parameters<TemplatedApp['any']>[1];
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

async function createAdapter() {
  const { createServerAdapter } = await loadBuilt<ServerModule>(
    root,
    'packages/server/dist/esm/index.js',
  );
  const api = await loadBuilt<ServerImplementation>(root, 'packages/fetch/dist/node-ponyfill.js');
  return createServerAdapter(scenario.createHandler(api));
}

async function listenNode(): Promise<number> {
  const server = createServer(await createAdapter());
  await new Promise<void>(resolve => server.listen(0, hostname, resolve));
  return (server.address() as AddressInfo).port;
}

async function listenUWS(): Promise<number> {
  // Both builds use this copy of uWebSockets.js, so only our own code differs.
  const { default: uws } = await import('uWebSockets.js');
  const app = uws.App().any('/*', await createAdapter());
  return new Promise((resolve, reject) => {
    app.listen(hostname, 0, socket => {
      if (socket) {
        resolve(uws.us_socket_local_port(socket));
      } else {
        reject(new Error('uWebSockets.js could not listen'));
      }
    });
  });
}

const listen = { node: listenNode, srvx: listenSrvx, uws: listenUWS };
const port = await listen[kind]();

onRequest(() => process.cpuUsage());

announce({ port });
