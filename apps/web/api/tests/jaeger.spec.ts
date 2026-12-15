import { afterEach, describe, expect, it, vi } from 'vitest';
import { syntheticJaegerTrace } from '@visomi-stack/dev-testing';

import { createObservabilityQuery } from '../src/observability/jaeger';

const url = 'http://127.0.0.1:16686';
const configured = { JAEGER_QUERY_URL: url };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('private Jaeger query', () => {
  it.each([
    { JAEGER_QUERY_USERNAME: 'synthetic', JAEGER_QUERY_PASSWORD: 'synthetic' },
    { JAEGER_QUERY_URL: 'invalid' },
    { JAEGER_QUERY_URL: 'file:///tmp/traces' },
    { JAEGER_QUERY_URL: 'http://synthetic@localhost:16686' },
    { JAEGER_QUERY_URL: 'http://:synthetic@localhost:16686' },
    { JAEGER_QUERY_URL: `${url}?q=synthetic` },
    { JAEGER_QUERY_URL: `${url}#synthetic` },
    { ...configured, JAEGER_QUERY_PASSWORD: 'synthetic' },
    { ...configured, JAEGER_QUERY_USERNAME: 'synthetic' },
    { ...configured, JAEGER_QUERY_USERNAME: 'synthetic:name', JAEGER_QUERY_PASSWORD: 'synthetic' },
  ])('rejects misconfiguration before making a request', async (environment) => {
    const fetch = vi.fn();

    vi.stubGlobal('fetch', fetch);

    const result = await createObservabilityQuery(environment)();

    expect(result).toEqual({ state: 'query_error' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('marks the search limit and returns at most 20 recent failures', async () => {
    const trace = syntheticJaegerTrace('http.request');
    const [resource] = trace.result.resourceSpans;
    const [scope] = resource.scopeSpans;
    const [, failed] = scope.spans;

    scope.spans = Array.from({ length: 100 }, (_, index) => ({
      ...failed,
      traceId: (index + 1).toString(16).padStart(32, '0'),
    }));

    const fetch = vi.fn((endpoint: URL) => {
      const body = endpoint.searchParams.get('query.operationName') === 'http.request' ? trace : { result: {} };

      return new Response(JSON.stringify(body));
    });

    vi.stubGlobal('fetch', fetch);

    const result = await createObservabilityQuery(configured)();

    expect(result).toMatchObject({ state: 'ready', limited: true, groups: [{ count: 100, failureRate: 1 }] });

    if (result.state === 'ready') {
      expect(result.failures).toHaveLength(20);
    }
  });

  it.each([204, 200, 404])('treats an unrecognized response with status %i as a query error', async (status) => {
    vi.stubGlobal('fetch', () => new Response(status === 204 ? null : '', { status }));

    const result = await createObservabilityQuery(configured)();

    expect(result).toEqual({ state: 'query_error' });
  });

  it('passes a shared deadline and rejects redirects for all requests', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const fetch = vi.fn(
      (_url: URL, { signal }: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        }),
    );

    vi.stubGlobal('fetch', fetch);

    const pending = createObservabilityQuery(configured)();

    expect(timeout).toHaveBeenCalledWith(5_000);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ redirect: 'error' }));

    deadline.abort();
    const result = await pending;

    expect(result).toEqual({ state: 'query_error' });
  });
});
