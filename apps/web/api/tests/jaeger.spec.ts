import { afterEach, describe, expect, it, vi } from 'vitest';
import { syntheticJaegerTrace } from '@visomi-stack/dev-testing';

import { createObservabilityQuery } from '../src/observability/jaeger';

import { traceOperations } from '@visomi-stack/web-shared-observability';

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

  it('reports the common covered range and excludes cutoff ties from grouped failures', async () => {
    const end = Date.now();

    vi.spyOn(Date, 'now').mockReturnValue(end);
    const trace = syntheticJaegerTrace('http.request', end - 1_000);
    const household = syntheticJaegerTrace('http.request', end - 500, 'household.invite.create');
    const [resource] = trace.result.resourceSpans;
    const [scope] = resource.scopeSpans;
    const [, failed] = scope.spans;

    scope.spans = Array.from({ length: 100 }, (_, index) => ({
      ...failed,
      traceId: (index + 1).toString(16).padStart(32, '0'),
      ...(index < 2 && { startTimeUnixNano: `${end - 1_001}000000` }),
    }));

    const fetch = vi.fn((endpoint: URL) => {
      const records =
        endpoint.searchParams.get('query.operationName') === 'http.request' ? [trace, household] : [{ result: {} }];

      return new Response(records.map((record) => JSON.stringify(record)).join('\n'));
    });

    vi.stubGlobal('fetch', fetch);

    const result = await createObservabilityQuery(configured)();

    expect(result).toMatchObject({
      state: 'ready',
      limited: true,
      coveredRange: { start: end - 1_000, end },
      backend: {
        groups: [
          { name: 'household.invite.create', feature: 'household', count: 2, failureRate: 0.5 },
          { name: 'observability.example', feature: 'observability', count: 98, failureRate: 1 },
        ],
        failures: [
          { name: 'household.invite.create', category: 'rejected', count: 1 },
          { name: 'observability.example', category: 'rejected', count: 98 },
        ],
      },
    });

    if (!(result.state === 'ready')) {
      return;
    }

    expect(result.backend.series.every(({ buckets }) => buckets.every(({ metrics }) => metrics === null))).toBe(true);
  });

  it('reports no covered interval when a browser search is capped at the window end', async () => {
    const end = Date.now();

    vi.spyOn(Date, 'now').mockReturnValue(end);
    const browser = syntheticJaegerTrace('frontend.flow', end - 2);
    const [scope] = browser.result.resourceSpans[0].scopeSpans;
    const [, failure] = scope.spans;

    scope.spans = Array.from({ length: 100 }, (_, index) => ({
      ...failure,
      traceId: (index + 1).toString(16).padStart(32, '0'),
    }));

    vi.stubGlobal('fetch', (endpoint: URL) => {
      const operation = endpoint.searchParams.get('query.operationName');

      if (operation === 'frontend.flow') {
        return Response.json(browser);
      }

      return Response.json(operation === 'http.request' ? syntheticJaegerTrace(operation) : { result: {} });
    });

    const result = await createObservabilityQuery(configured)();

    expect(result).toMatchObject({
      state: 'ready',
      limited: true,
      coveredRange: null,
      backend: {
        groups: [],
        failures: [],
        series: [{ buckets: Array.from({ length: 12 }, () => ({ metrics: null })) }],
      },
      usage: { groups: [], failures: [] },
    });
  });

  it('queries standalone realtime and accepts only reviewed realtime operations from that service', async () => {
    const realtime = syntheticJaegerTrace('realtime.operation');
    const [resource] = realtime.result.resourceSpans;
    const [scope] = resource.scopeSpans;
    const [success, failure] = scope.spans;

    resource.resource.attributes[0].value.stringValue = 'realtime';
    success.attributes.push({ key: 'operation', value: { stringValue: 'realtime.handshake' } });
    failure.attributes.push({ key: 'operation', value: { stringValue: 'SYNTHETIC_PRIVATE_OPERATION' } });
    scope.spans.push({ ...failure, spanId: '1'.repeat(16), name: 'auth.session.lost' });

    const fetch = vi.fn((endpoint: URL) => {
      const { searchParams } = endpoint;

      if (
        searchParams.get('query.serviceName') === 'realtime' &&
        searchParams.get('query.operationName') === 'realtime.operation'
      ) {
        return Response.json(realtime);
      }

      return Response.json({ result: {} });
    });

    vi.stubGlobal('fetch', fetch);

    const result = await createObservabilityQuery(configured)();

    expect(result).toMatchObject({
      state: 'ready',
      limited: false,
      backend: {
        groups: [{ feature: 'realtime', name: 'realtime.handshake', count: 1, failed: 0 }],
        operations: ['realtime.handshake'],
        failures: [],
      },
      usage: { groups: [], failures: [] },
    });
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC_PRIVATE_OPERATION');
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
    expect(fetch).toHaveBeenCalledTimes(traceOperations.length + 1);
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ redirect: 'error' }));

    deadline.abort();
    const result = await pending;

    expect(result).toEqual({ state: 'query_error' });
  });
});
