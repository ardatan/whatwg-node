export interface ServerImplementation {
  Response: typeof globalThis.Response;
  ReadableStream: typeof globalThis.ReadableStream;
}

export interface ServerScenario {
  name: string;
  request: { method: 'GET' | 'POST'; body?: string };
  expected: string;
  createHandler(api: ServerImplementation): (req: Request) => Response | Promise<Response>;
}

const CHUNK = new Uint8Array(4 * 1024).fill(120);
const CHUNKS = 16;

export const serverScenarios: Record<string, ServerScenario> = {
  text: {
    name: 'GET plain text',
    request: { method: 'GET' },
    expected: 'Hello, World!',
    createHandler:
      ({ Response }) =>
      () =>
        new Response('Hello, World!'),
  },
  json: {
    name: 'GET JSON',
    request: { method: 'GET' },
    expected: '{"message":"Hello, World!"}',
    createHandler:
      ({ Response }) =>
      () =>
        Response.json({ message: 'Hello, World!' }),
  },
  'post-json': {
    name: 'POST JSON body',
    request: { method: 'POST', body: '{"name":"World"}' },
    expected: '{"message":"Hello, World!"}',
    createHandler:
      ({ Response }) =>
      async req => {
        const { name } = (await req.json()) as { name: string };
        return Response.json({ message: `Hello, ${name}!` });
      },
  },
  stream: {
    name: 'GET streamed 64 KB',
    request: { method: 'GET' },
    expected: 'x'.repeat(CHUNK.length * CHUNKS),
    createHandler:
      ({ Response, ReadableStream }) =>
      () => {
        let sent = 0;
        return new Response(
          new ReadableStream<Uint8Array<ArrayBuffer>>({
            pull(controller) {
              if (sent++ < CHUNKS) {
                controller.enqueue(CHUNK);
              } else {
                controller.close();
              }
            },
          }),
          { headers: { 'content-type': 'application/octet-stream' } },
        );
      },
  },
};

/**
 * The uWebSockets.js path has its own code for reading a body, for sending a string and
 * for sending a stream. GET plain text would take the same path as GET JSON.
 */
export const uwsScenarios: Record<string, ServerScenario> = {
  json: serverScenarios['json']!,
  'post-json': serverScenarios['post-json']!,
  stream: serverScenarios['stream']!,
};
