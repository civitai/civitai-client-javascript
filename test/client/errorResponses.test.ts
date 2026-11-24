import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createCivitaiClient } from '../../src/client/CivitaiClient';
import { submitWorkflow } from '../../src/generated';

type Fixture = { status: number; headers?: Record<string, string>; body?: string };

describe('createCivitaiClient error responses', () => {
  let server: Server;
  let fixture: Fixture;
  let client: ReturnType<typeof createCivitaiClient>;

  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(fixture.status, fixture.headers ?? {});
        res.end(fixture.body ?? '');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    client = createCivitaiClient({ baseUrl: `http://127.0.0.1:${port}`, auth: 'test-token' });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });

  const submit = () => submitWorkflow({ client, body: { steps: [] }, query: { whatif: true } });

  const json = (status: number, body: unknown, headers: Record<string, string> = {}): Fixture => ({
    status,
    headers: { 'Content-Type': 'application/problem+json', 'X-Request-Id': 'req-1', ...headers },
    body: JSON.stringify(body),
  });

  describe('problem details bodies are passed through unchanged', () => {
    test.each([
      [400, { status: 400, title: 'Validation failed', errors: { steps: ['A step is required'] } }],
      [402, { status: 402, detail: 'budgetExceeded' }],
      [403, { status: 403, detail: 'AIServicesWrite is required' }],
      [500, { status: 500, detail: 'Something broke', traceId: 'abc' }],
    ])('%i', async (status, body) => {
      fixture = json(status, body);
      const result = await submit();

      expect(result.data).toBeUndefined();
      expect(result.error).toEqual(body);
      expect(result.response.status).toBe(status);
      expect(result.response.headers.get('x-request-id')).toBe('req-1');
      expect(result.response.headers.get('content-type')).toBe('application/problem+json');
      // The original response is returned, not a rebuilt one.
      expect(result.response.url).toMatch(/\/v2\/consumer\/workflows\?whatif=true$/);
    });

    test('429 keeps Retry-After and rate limit headers', async () => {
      fixture = json(
        429,
        { status: 429, detail: 'Rate limit exceeded' },
        { 'Retry-After': '10', RateLimit: '"buzz";r=0;t=10' }
      );
      const result = await submit();

      expect(result.error).toEqual({ status: 429, detail: 'Rate limit exceeded' });
      expect(result.response.headers.get('retry-after')).toBe('10');
      expect(result.response.headers.get('ratelimit')).toBe('"buzz";r=0;t=10');
    });
  });

  test('a JSON object without status gets the response status added', async () => {
    const body = { error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } };
    fixture = {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '5' },
      body: JSON.stringify(body),
    };
    const result = await submit();

    expect(result.error).toEqual({ ...body, status: 429 });
    expect(result.response.status).toBe(429);
    expect(result.response.headers.get('retry-after')).toBe('5');
    expect(result.response.headers.get('content-type')).toBe('application/json');
  });

  test('a plain-text body becomes detail', async () => {
    fixture = {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '30' },
      body: '  Service is restarting  \n',
    };
    const result = await submit();

    expect(result.error).toEqual({ status: 503, detail: 'Service is restarting' });
    expect(result.response.headers.get('retry-after')).toBe('30');
    expect(result.response.headers.get('content-type')).toBe('application/json');
  });

  test('an HTML body falls back to the reason phrase', async () => {
    fixture = {
      status: 502,
      headers: { 'Content-Type': 'text/html', 'X-Request-Id': 'gw-1' },
      body: '<!DOCTYPE html><html><body>Bad gateway</body></html>',
    };
    const result = await submit();

    expect(result.error).toEqual({ status: 502, detail: 'Bad Gateway' });
    expect(result.response.headers.get('x-request-id')).toBe('gw-1');
    expect(result.response.headers.get('content-type')).toBe('application/json');
    expect(result.response.headers.get('content-length')).toBeNull();
  });

  test('an empty body falls back to the reason phrase', async () => {
    fixture = { status: 401, headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' } };
    const result = await submit();

    expect(result.error).toEqual({ status: 401, detail: 'Unauthorized' });
    expect(result.response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
  });

  test('a JSON string body becomes detail', async () => {
    fixture = {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
      body: '"steps must not be empty"',
    };
    const result = await submit();

    expect(result.error).toEqual({ status: 400, detail: 'steps must not be empty' });
  });

  test('a JSON array body falls back to the reason phrase', async () => {
    fixture = { status: 400, headers: { 'Content-Type': 'application/json' }, body: '["a"]' };
    const result = await submit();

    expect(result.error).toEqual({ status: 400, detail: 'Bad Request' });
  });

  test('throwOnError throws the normalized error', async () => {
    fixture = json(403, { status: 403, detail: 'Account blocked' });

    await expect(
      submitWorkflow({ client, body: { steps: [] }, throwOnError: true })
    ).rejects.toEqual({ status: 403, detail: 'Account blocked' });
  });

  test('successful responses are untouched', async () => {
    fixture = {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'ok-1' },
      body: JSON.stringify({ id: 'wf-1', steps: [] }),
    };
    const result = await submit();

    expect(result.error).toBeUndefined();
    expect(result.data).toEqual({ id: 'wf-1', steps: [] });
    expect(result.response.headers.get('x-request-id')).toBe('ok-1');
  });
});
