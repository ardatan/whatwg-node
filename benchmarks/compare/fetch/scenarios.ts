export interface FetchImplementation {
  fetch: typeof globalThis.fetch;
  FormData: typeof globalThis.FormData;
  File: typeof globalThis.File;
}

export interface FetchScenario {
  name: string;
  concurrency: number;
  /** Environment of every contender's process in this scenario. */
  env?: Record<string, string>;
  run(api: FetchImplementation, origin: string): Promise<void>;
  /**
   * Check what the server receives. This runs once per process and not per request,
   * because parsing uploads in the server would add the same cost to every contender.
   */
  verify?(api: FetchImplementation, origin: string): Promise<void>;
}

export const SMALL_JSON = JSON.stringify({ id: 1, name: 'Ada Lovelace', tags: ['a', 'b', 'c'] });
export const LARGE_CHUNK = Buffer.alloc(64 * 1024, 'x');
export const LARGE_CHUNKS = 16;
const LARGE_SIZE = LARGE_CHUNK.length * LARGE_CHUNKS;

/**
 * glibc returns freed 64 KB chunks to the kernel, and the next chunks fault again. How often
 * that happens differs from process to process, so two equal builds can differ by more than
 * the noise margin. Keeping the memory removes those faults for every contender.
 */
const KEEP_FREED_MEMORY = {
  MALLOC_TRIM_THRESHOLD_: String(1024 * 1024 * 1024),
  MALLOC_MMAP_THRESHOLD_: String(1024 * 1024 * 1024),
  MALLOC_TOP_PAD_: String(64 * 1024 * 1024),
};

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

function assertOk(res: Response) {
  assertEqual(res.status, 200);
}

function postJson({ fetch }: FetchImplementation, url: string) {
  return fetch(url, { method: 'POST', headers: JSON_HEADERS, body: JSON_BODY });
}

function postForm({ fetch, FormData, File }: FetchImplementation, url: string) {
  const form = new FormData();
  form.append('name', 'Ada Lovelace');
  form.append('role', 'admin');
  form.append('file', new File([FILE_CONTENT], 'notes.txt', { type: 'text/plain' }));
  return fetch(url, { method: 'POST', body: form });
}

export const fetchScenarios: Record<string, FetchScenario> = {
  'get-json': {
    name: 'GET small JSON',
    concurrency: 32,
    async run({ fetch }, origin) {
      const res = await fetch(`${origin}/json`);
      assertOk(res);
      const body = (await res.json()) as { id: number };
      assertEqual(body.id, 1);
    },
  },
  'get-large-buffered': {
    name: 'GET 1 MB, `arrayBuffer()`',
    concurrency: 4,
    env: KEEP_FREED_MEMORY,
    async run({ fetch }, origin) {
      const res = await fetch(`${origin}/large`);
      assertOk(res);
      assertEqual((await res.arrayBuffer()).byteLength, LARGE_SIZE);
    },
  },
  'get-large-streamed': {
    name: 'GET 1 MB, streamed `body`',
    concurrency: 4,
    env: KEEP_FREED_MEMORY,
    async run({ fetch }, origin) {
      const res = await fetch(`${origin}/large`);
      assertOk(res);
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
    async run(api, origin) {
      const res = await postJson(api, `${origin}/upload`);
      assertOk(res);
      const body = (await res.json()) as { received: number };
      assertEqual(body.received, JSON_BODY.length);
    },
    async verify(api, origin) {
      const res = await postJson(api, `${origin}/echo`);
      assertOk(res);
      assertEqual(res.headers.get('content-type'), JSON_HEADERS['content-type']);
      assertEqual(await res.text(), JSON_BODY);
    },
  },
  'post-form-data': {
    name: 'POST FormData, 16 KB file',
    concurrency: 32,
    async run(api, origin) {
      const res = await postForm(api, `${origin}/upload`);
      assertOk(res);
      const body = (await res.json()) as { received: number };
      if (body.received <= FILE_CONTENT.length) {
        throw new Error(`The server received ${body.received} bytes of the form`);
      }
    },
    async verify(api, origin) {
      const res = await postForm(api, `${origin}/echo`);
      assertOk(res);
      // Node's parser, so that an implementation does not check its own encoding.
      const form = await new Response(await res.arrayBuffer(), {
        headers: { 'content-type': res.headers.get('content-type')! },
      }).formData();
      assertEqual([...form.keys()].join(), 'name,role,file');
      assertEqual(form.get('name'), 'Ada Lovelace');
      assertEqual(form.get('role'), 'admin');
      const file = form.get('file') as File;
      assertEqual(file.name, 'notes.txt');
      assertEqual(file.type, 'text/plain');
      assertEqual(await file.text(), FILE_CONTENT.toString());
    },
  },
};
