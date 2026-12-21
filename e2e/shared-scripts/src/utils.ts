import { exec } from 'node:child_process';
import { promises as fsPromises } from 'node:fs';
import { promisify } from 'node:util';

export { fsPromises };
export const execPromise = promisify(exec);

export async function getCommitId() {
  const { stdout } = await execPromise('git rev-parse HEAD');
  return (process.env.COMMIT_ID || stdout).toString().trim();
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isCloudflareWorkersDevScriptMissing(responseText: string) {
  if (responseText.includes('There is nothing here yet')) {
    return true;
  }
  try {
    const json = JSON.parse(responseText) as {
      cloudflare_error?: boolean;
      error_code?: number;
      error_name?: string;
    };
    return (
      json.cloudflare_error === true &&
      (json.error_code === 1042 || json.error_name === 'workers_dev_script_not_found')
    );
  } catch {
    return false;
  }
}

async function fetchDeployedJson(
  endpoint: string,
  init: RequestInit,
  retries = 5,
  timeout = 2000,
): Promise<{ response: Response; json: any }> {
  let lastResponseText: string | undefined;

  for (let attempt = 1; attempt <= retries; attempt++) {
    const response = await fetch(endpoint, init);
    const text = await response.text();
    lastResponseText = text;

    console.log(`ℹ️ Received for ${endpoint}: ${text}`);

    if (isCloudflareWorkersDevScriptMissing(text)) {
      console.warn(
        `ℹ️ Cloudflare workers.dev has not propagated ${endpoint} yet (attempt ${attempt}/${retries}), waiting ${timeout}ms...`,
      );
      if (attempt < retries) {
        await sleep(timeout);
      }
      continue;
    }

    const contentType = response.headers.get('Content-Type');
    if (contentType == null || !contentType.startsWith('application/json')) {
      throw new Error(
        `⚠️ Expected Response's Content-Type to be 'application/json', but received ${contentType} for ${response.url}`,
      );
    }

    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`⚠️ Failed to parse JSON; ${text}`);
    }

    return { response, json };
  }

  throw new Error(
    `⚠️ Cloudflare workers.dev script was not found for ${endpoint} after ${retries} attempts. Last response: ${lastResponseText}`,
  );
}

export async function waitForEndpoint(
  endpoint: string,
  retries: number,
  timeout = 10000,
): Promise<boolean> {
  let lastResponseText: string | undefined;
  for (let attempt = 1; attempt <= retries; attempt++) {
    console.info(`\tℹ️ Trying to connect to ${endpoint} (attempt ${attempt}/${retries})...`);
    try {
      const r = await fetch(endpoint, {
        method: 'GET',
        headers: {
          accept: 'text/html',
        },
      });

      lastResponseText = await r.text();

      if (!r.ok || isCloudflareWorkersDevScriptMissing(lastResponseText)) {
        throw new Error(
          `⚠️ Endpoint not ready yet, status code is ${r.status} ${r.statusText}`.trim(),
        );
      }

      if (lastResponseText.includes('Vercel')) {
        throw new Error(`⚠️ Endpoint not ready yet, response text includes "Vercel"`);
      }

      if (lastResponseText.includes('<title>Microsoft')) {
        throw new Error(`⚠️ Endpoint not ready yet, response text includes "<title>Microsoft"`);
      }

      console.log(`\t✅ Endpoint is ready!`);
      return true;
    } catch (e: any) {
      console.warn(
        attempt < retries
          ? `ℹ️ Failed to connect to endpoint: ${endpoint}, waiting ${timeout}ms...`
          : `ℹ️ Failed to connect to endpoint: ${endpoint}`,
        e.message,
      );

      if (attempt < retries) {
        await sleep(timeout);
      }
    }
  }

  throw new Error(
    `⚠️ Failed to connect to endpoint: ${endpoint} (attempts: ${retries}) and last response was: ${lastResponseText}`,
  );
}

export function env(name: string): string {
  const envVar = process.env[name];
  if (!envVar) {
    throw new Error(`⚠️ Environment variable ${name} not set`);
  }

  return envVar;
}

export async function assertGET(endpoint: string) {
  const { response, json } = await fetchDeployedJson(endpoint, {
    method: 'GET',
    headers: {
      accept: 'application/json',
    },
  });

  if (json.method !== 'GET') {
    throw new Error(`⚠️ Expected 'GET', but received ${json.method} for ${response.url}`);
  }

  const headers = new Headers(json.headers);
  const acceptValue = headers.get('accept');

  if (!acceptValue?.startsWith('application/json')) {
    throw new Error(
      `⚠️ Expected Sent Request's 'accept' to be 'application/json', but received ${acceptValue} for ${response.url}`,
    );
  }

  console.log(`\t✅ GET is available`);
}

export async function assertPOST(endpoint: string) {
  const { response, json } = await fetchDeployedJson(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      name: 'pulumi',
    }),
  });

  if (json.method !== 'POST') {
    throw new Error(`⚠️ Expected 'POST', but received ${json.method} for ${response.url}`);
  }

  const headers = new Headers(json.headers);
  const acceptValue = headers.get('accept');

  if (!acceptValue?.startsWith('application/json')) {
    throw new Error(
      `⚠️ Expected Sent Request's 'accept' to be 'application/json', but received ${acceptValue} for ${response.url}`,
    );
  }

  if (json.reqText !== '{"name":"pulumi"}') {
    throw new Error(
      `⚠️ Expected '{"name":"pulumi"}', but received ${json.reqText} for ${response.url}`,
    );
  }

  console.log(`\t✅ POST is available`);
}

export async function assertDeployedEndpoint(url: string, retries = 5, timeout = 10000) {
  await waitForEndpoint(url, retries, timeout);
  const results = await Promise.allSettled([assertGET(url), assertPOST(url)]);
  let failed = false;
  results.forEach(result => {
    if (result.status === 'rejected') {
      failed = true;
      console.error(result.reason);
    }
  });
  if (failed) {
    throw new Error('⚠️ Some tests failed');
  }
}
