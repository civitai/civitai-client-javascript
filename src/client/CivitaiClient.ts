import { createClient, createConfig } from '../generated/client/index.js';
import { ProblemDetails } from '../generated/index.js';

type ClientConfig = {
  env?: 'dev' | 'prod';
  baseUrl?: string;
  base?: string; // TODO - implement a base path override
  auth: string;
};

export function createCivitaiClient(config: ClientConfig) {
  const client = createClient(
    createConfig({
      baseUrl: config.baseUrl
        ? config.baseUrl
        : config.env === 'dev'
          ? 'https://orchestration-dev.civitai.com'
          : 'https://orchestration.civitai.com',
      headers: {
        Authorization: `Bearer ${config.auth}`,
      },
    })
  );

  client.interceptors.response.use(normalizeErrorResponse);

  return client;
}

/**
 * Guarantees that an error response's body is a JSON object with a numeric `status`, so the
 * generated client's `error` is always `ProblemDetails`-shaped.
 *
 * A body that already satisfies this is left untouched: the original response (headers, url and
 * body) is returned as-is. Otherwise a replacement response is built that keeps the original
 * headers, with `Content-Type`/`Content-Length` corrected when the body is replaced.
 *
 * This runs as a response interceptor rather than an error interceptor because the generated
 * fetch client passes the original error to every error interceptor instead of chaining them, so
 * normalization there would not reach interceptors registered by consumers.
 */
async function normalizeErrorResponse(response: Response): Promise<Response> {
  // `new Response` only accepts 200-599, and only error statuses carry a problem body.
  if (response.status < 400 || response.status > 599) return response;

  let text = '';
  try {
    text = await response.clone().text();
  } catch {
    // An unreadable body is treated as empty.
  }

  const parsed = parseJson(text);
  const headers = new Headers(response.headers);
  let problem: ProblemDetails;

  if (isObject(parsed)) {
    if (typeof parsed.status === 'number') return response;
    // A JSON error body that isn't problem details (e.g. an OpenAI-style `{ error: {...} }`).
    problem = { ...parsed, status: response.status };
  } else {
    problem = { status: response.status, detail: describeNonJsonBody(response, text, parsed) };
    headers.set('Content-Type', 'application/json');
  }

  headers.delete('Content-Length');
  return new Response(JSON.stringify(problem), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * A plain-text body is a human-readable explanation, so it becomes `detail`. Markup (e.g. a
 * gateway's HTML error page) and empty bodies are not, so they fall back to the reason phrase.
 */
function describeNonJsonBody(response: Response, text: string, parsed: unknown): string {
  const mediaType = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  const trimmed = text.trim();
  if (mediaType === 'text/plain' && trimmed) return trimmed;
  if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
  return response.statusText;
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
