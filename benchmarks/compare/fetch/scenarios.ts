export interface FetchImplementation {
  fetch: typeof globalThis.fetch;
  FormData: typeof globalThis.FormData;
  File: typeof globalThis.File;
}

export interface FetchScenario {
  name: string;
  concurrency: number;
  run(api: FetchImplementation, origin: string): Promise<void>;
}

export const SMALL_JSON = JSON.stringify({ id: 1, name: 'Ada Lovelace', tags: ['a', 'b', 'c'] });
export const LARGE_CHUNK = Buffer.alloc(64 * 1024, 'x');
export const LARGE_CHUNKS = 16;
const LARGE_SIZE = LARGE_CHUNK.length * LARGE_CHUNKS;

const JSON_BODY = JSON.stringify({
  query: 'query Users($first: Int!) { users(first: $first) { id name email } }',
  variables: { first: 50 },
});
const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' };
const FILE_CONTENT = Buffer.alloc(16 * 1024, 'f');

// Every scenario checks what it read, so an implementation cannot win by skipping work.
function assertEqual(actual: unknown, expected: unknown) {
  if (actual !== expected) {
    throw new Error(`Expected ${expected}, received ${actual}`);
  }
}

export const fetchScenarios: Record<string, FetchScenario> = {
  'get-json': {
    name: 'GET small JSON',
    concurrency: 32,
    async run({ fetch }, origin) {
      const res = await fetch(`${origin}/json`);
      const body = (await res.json()) as { id: number };
      assertEqual(body.id, 1);
    },
  },
  'get-large-buffered': {
    name: 'GET 1 MB, `arrayBuffer()`',
    concurrency: 4,
    async run({ fetch }, origin) {
      const res = await fetch(`${origin}/large`);
      assertEqual((await res.arrayBuffer()).byteLength, LARGE_SIZE);
    },
  },
  'get-large-streamed': {
    name: 'GET 1 MB, streamed `body`',
    concurrency: 4,
    async run({ fetch }, origin) {
      const res = await fetch(`${origin}/large`);
      let size = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
      }
      assertEqual(size, LARGE_SIZE);
    },
  },
  'post-json': {
    name: 'POST JSON',
    concurrency: 32,
    async run({ fetch }, origin) {
      const res = await fetch(`${origin}/upload`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON_BODY,
      });
      const body = (await res.json()) as { received: number };
      assertEqual(body.received, JSON_BODY.length);
    },
  },
  'post-form-data': {
    name: 'POST FormData, 16 KB file',
    concurrency: 32,
    async run({ fetch, FormData, File }, origin) {
      const form = new FormData();
      form.append('name', 'Ada Lovelace');
      form.append('role', 'admin');
      form.append('file', new File([FILE_CONTENT], 'notes.txt', { type: 'text/plain' }));
      const res = await fetch(`${origin}/upload`, { method: 'POST', body: form });
      const body = (await res.json()) as { received: number };
      if (body.received <= FILE_CONTENT.length) {
        throw new Error(`The server received ${body.received} bytes of the form`);
      }
    },
  },
};
