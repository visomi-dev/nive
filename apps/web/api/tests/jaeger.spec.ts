import { afterEach, describe, expect, it, vi } from 'vitest';
import { syntheticJaegerTrace } from '@visomi-stack/dev-testing';

import { createObservabilityQuery } from '../src/observability/jaeger';

import { telemetryBucketCount } from '@visomi-stack/web-shared-observability';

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

  it.each([150, 3_000])('draws all 24-hour buckets with %i recent traces', async (count) => {
    const end = Date.now();

    vi.spyOn(Date, 'now').mockReturnValue(end);
    const trace = syntheticJaegerTrace('http.request', end - 1_000);
    const [scope] = trace.result.resourceSpans[0].scopeSpans;
    const [, failed] = scope.spans;

    scope.spans = Array.from({ length: count }, (_, index) => ({
      ...failed,
      traceId: (index + 1).toString(16).padStart(32, '0'),
    }));

    vi.stubGlobal('fetch', (endpoint: URL) => {
      const params = endpoint.searchParams;
      const isLatestHttp =
        params.get('query.operationName') === 'http.request' && Date.parse(params.get('query.startTimeMax')!) === end;

      return Response.json(isLatestHttp ? trace : { result: {} });
    });

    const result = await createObservabilityQuery(configured)();

    expect(result).toMatchObject({
      state: 'ready',
      incomplete: count === 3_000,
      backend: {
        groups: [{ count, failed: count }],
        series: [
          {
            buckets: [
              ...Array.from({ length: 11 }, () => ({ coverage: 'complete', metrics: { count: 0 } })),
              { coverage: count === 3_000 ? 'partial' : 'complete', metrics: { count, failureRate: 1 } },
            ],
          },
        ],
      },
    });
  });

  it('deduplicates a trace returned by both searches on a shared boundary', async () => {
    const end = Date.now();
    const border = end - 2 * 3_600_000;

    vi.spyOn(Date, 'now').mockReturnValue(end);

    const trace = syntheticJaegerTrace('http.request', border - 1);
    const respond = vi.fn((endpoint: URL) => {
      const params = endpoint.searchParams;
      const min = Date.parse(params.get('query.startTimeMin')!);
      const max = Date.parse(params.get('query.startTimeMax')!);

      return Response.json(
        params.get('query.operationName') === 'http.request' && (min === border || max === border)
          ? trace
          : { result: {} },
      );
    });

    vi.stubGlobal('fetch', respond);

    const result = await createObservabilityQuery(configured)();

    expect(result).toMatchObject({
      incomplete: false,
      backend: {
        groups: [{ count: 2 }],
        series: [
          {
            buckets: [
              ...Array.from({ length: 11 }, () => ({ coverage: 'complete', metrics: { count: 0 } })),
              { coverage: 'complete', metrics: { count: 2 } },
            ],
          },
        ],
      },
    });
  });

  it('does not change backend coverage when a low-volume activity search reaches its limit', async () => {
    const browser = syntheticJaegerTrace('frontend.flow');
    const [scope] = browser.result.resourceSpans[0].scopeSpans;
    const [, failure] = scope.spans;

    scope.spans = Array.from({ length: 500 }, (_, index) => ({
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
      incomplete: true,
      backend: { groups: [{ count: 2 }] },
      usage: { groups: [{ count: 500 }] },
    });
    expect(result.state === 'ready' && result.backend.series[0].buckets.map(({ coverage }) => coverage)).toEqual(
      Array(telemetryBucketCount).fill('complete'),
    );
  });

  it.each(['{"result":{"resourceSpans":[null]}}', '{"error":{"message":"SYNTHETIC_PRIVATE_ERROR"}}', 'invalid_json'])(
    'discards a malformed or interrupted bucket after an otherwise valid envelope',
    async (invalid) => {
      const end = Date.now();
      const hour = 3_600_000;

      vi.spyOn(Date, 'now').mockReturnValue(end);
      vi.stubGlobal('fetch', (endpoint: URL) => {
        const params = endpoint.searchParams;
        const max = Date.parse(params.get('query.startTimeMax')!);

        if (params.get('query.operationName') !== 'http.request') {
          return Response.json({ result: {} });
        }

        if (max === end - 2 * hour) {
          const validLine = JSON.stringify(syntheticJaegerTrace('http.request', max - 1_000));

          return new Response(`${validLine}
${invalid}`);
        }

        return Response.json(max === end ? syntheticJaegerTrace('http.request', end - 1_000) : { result: {} });
      });

      const result = await createObservabilityQuery(configured)();

      expect(result).toMatchObject({
        state: 'ready',
        incomplete: true,
        backend: {
          groups: [{ count: 2 }],
          series: [
            {
              buckets: [
                ...Array.from({ length: 10 }, () => ({ coverage: 'complete', metrics: { count: 0 } })),
                { coverage: 'unavailable', metrics: null },
                { coverage: 'complete', metrics: { count: 2 } },
              ],
            },
          ],
        },
      });
    },
  );

  it('keeps measured data when the shared response byte budget is exhausted', async () => {
    const cancel = vi.fn().mockRejectedValue(new Error('SYNTHETIC_CANCEL_FAILED'));
    const fetch = vi.fn(() => {
      if (fetch.mock.calls.length === 1) {
        return Response.json(syntheticJaegerTrace('http.request'));
      }

      // Each response is under its own cap. Reuse a byte chunk across responses.
      return new Response(
        new ReadableStream({
          cancel,
          start(controller) {
            for (let chunk = 0; chunk < 3; chunk++) {
              controller.enqueue(padding);
            }

            controller.enqueue(document);
            controller.close();
          },
        }),
      );
    });
    const padding = new Uint8Array(1024 * 1024).fill(32);
    const document = new TextEncoder().encode('{"result":{}}');

    vi.stubGlobal('fetch', fetch);

    const result = await createObservabilityQuery(configured)();

    expect(fetch.mock.calls.length).toBeLessThan(43);
    expect(cancel).toHaveBeenCalled();
    expect(result).toMatchObject({
      state: 'ready',
      incomplete: true,
      backend: {
        groups: [{ count: 2 }],
        series: [
          {
            buckets: expect.arrayContaining([
              { at: expect.any(Number), coverage: 'unavailable', metrics: null },
              { at: expect.any(Number), coverage: 'complete', metrics: expect.objectContaining({ count: 2 }) },
            ]),
          },
        ],
      },
    });
  });

  it.each([false, true])(
    'keeps reviewed standalone realtime measurements when the gateway realtime search fails: %s',
    async (gatewayFails) => {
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

        if (gatewayFails && searchParams.get('query.operationName') === 'realtime.operation') {
          return new Response('SYNTHETIC_FAILURE', { status: 500 });
        }

        return Response.json({ result: {} });
      });

      vi.stubGlobal('fetch', fetch);

      const result = await createObservabilityQuery(configured)();

      expect(result).toMatchObject({
        state: 'ready',
        incomplete: gatewayFails,
        backend: {
          groups: [{ feature: 'realtime', name: 'realtime.handshake', count: 1, failed: 0 }],
          operations: ['realtime.handshake'],
          series: [
            {
              buckets: expect.arrayContaining([
                {
                  at: expect.any(Number),
                  coverage: gatewayFails ? 'partial' : 'complete',
                  metrics: expect.objectContaining({ count: 1 }),
                },
              ]),
            },
          ],
          failures: [],
        },
        usage: { groups: [], failures: [] },
      });
      expect(JSON.stringify(result)).not.toContain('SYNTHETIC_PRIVATE_OPERATION');
    },
  );

  it('keeps completed buckets when the shared deadline expires', async () => {
    const deadline = new AbortController();

    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 10_000 ? deadline.signal : new AbortController().signal,
    );

    const fetch = vi.fn((_url: URL, { signal }: RequestInit) => {
      if (fetch.mock.calls.length === 1) {
        return Promise.resolve(Response.json(syntheticJaegerTrace('http.request')));
      }

      return new Promise<Response>((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
    });

    vi.stubGlobal('fetch', fetch);

    const pending = createObservabilityQuery(configured)();

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));

    deadline.abort();

    await expect(pending).resolves.toMatchObject({
      state: 'ready',
      incomplete: true,
      backend: {
        series: [
          {
            buckets: [
              ...Array.from({ length: 11 }, () => ({ coverage: 'unavailable', metrics: null })),
              { coverage: 'complete', metrics: { count: 2 } },
            ],
          },
        ],
      },
    });
  });

  it.each([204, 200, 404])('treats an unrecognized response with status %i as a query error', async (status) => {
    vi.stubGlobal('fetch', () => new Response(status === 204 ? null : '', { status }));

    const result = await createObservabilityQuery(configured)();

    expect(result).toEqual({ state: 'query_error' });
  });

  it('passes a shared deadline and rejects redirects for all requests', async () => {
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => (ms === 10_000 ? deadline.signal : new AbortController().signal));
    const fetch = vi.fn(
      (_url: URL, { signal }: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        }),
    );

    vi.stubGlobal('fetch', fetch);

    const pending = createObservabilityQuery(configured)();

    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(timeout).toHaveBeenCalledWith(2_500);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ redirect: 'error' }));

    deadline.abort();
    const result = await pending;

    expect(result).toEqual({ state: 'query_error' });
  });
});
