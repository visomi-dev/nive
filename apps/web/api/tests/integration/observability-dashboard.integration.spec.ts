import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { syntheticJaegerTrace, syntheticFailureTraceId, syntheticTraceMarker } from '@visomi-stack/dev-testing';

import { createApp } from '../../src/app';

import { authenticationFixture } from './support/auth';

import { traceOperations } from '@visomi-stack/web-shared-observability';

const path = '/admin/observability';
const authorization = `Basic ${Buffer.from('synthetic:query').toString('base64')}`;

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

describe('owner observability dashboard', () => {
  beforeAll(() => {
    vi.stubEnv('JAEGER_QUERY_URL', '');
    vi.stubEnv('JAEGER_QUERY_USERNAME', '');
    vi.stubEnv('JAEGER_QUERY_PASSWORD', '');
  });

  const auth = authenticationFixture();
  const requests: { url: URL; authorization?: string }[] = [];
  let mode: 'data' | 'empty' | 'error' | 'partial' | 'oversize' | 'limited' = 'data';
  let jaeger: Server;
  let api: Server;
  let origin: string;

  beforeAll(async () => {
    jaeger = createServer((request, response) => {
      const url = new URL(request.url!, 'http://127.0.0.1');

      requests.push({ url, authorization: request.headers.authorization });

      if (mode === 'error') {
        response.writeHead(500).end(syntheticTraceMarker);

        return;
      }

      const operation = url.searchParams.get('query.operationName')!;

      if (mode === 'empty' || operation === 'frontend.vault.phase' || operation === 'auth.session.lost') {
        response.writeHead(404).end(JSON.stringify({ error: { message: 'No traces found' } }));

        return;
      }

      const trace = syntheticJaegerTrace(operation);

      if (mode === 'limited' && operation === 'http.request') {
        const [scope] = trace.result.resourceSpans[0].scopeSpans;
        const [sample] = scope.spans;
        const newest = Date.parse(url.searchParams.get('query.startTimeMax')!) - 1_000;
        const oldest = newest - 3 * 3_600_000;

        scope.spans = Array.from({ length: 100 }, (_, index) => {
          const at = index === 0 ? oldest : newest;

          return {
            ...sample,
            traceId: (index + 1).toString(16).padStart(32, '0'),
            startTimeUnixNano: `${at}000000`,
            endTimeUnixNano: `${at + 20}000000`,
          };
        });
      }

      const envelope = JSON.stringify(trace);

      if (mode === 'oversize') {
        response.end(' '.repeat(2 * 1024 * 1024 + 1));

        return;
      }

      response.end(mode === 'partial' ? `${envelope}\n{"error":{"message":"${syntheticTraceMarker}"}}` : envelope);
    });
    const queryOrigin = await listen(jaeger);

    vi.stubEnv('JAEGER_QUERY_URL', queryOrigin);
    vi.stubEnv('JAEGER_QUERY_USERNAME', 'synthetic');
    vi.stubEnv('JAEGER_QUERY_PASSWORD', 'query');

    api = createServer(createApp({ auth: auth.runtime }));
    const apiOrigin = await listen(api);

    origin = apiOrigin;

    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();

    await Promise.all(
      [api, jaeger].filter(Boolean).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  });

  it('requires a current admin role and gates the example with the same policy', async () => {
    mode = 'data';
    requests.length = 0;
    const { browser, userId } = await auth.signup();

    const anonymous = await fetch(`${origin}${path}`);
    const denied = await fetch(`${origin}${path}`, { headers: { cookie: browser.cookie } });
    const exampleDenied = await fetch(`${origin}${path}/example`, { headers: { cookie: browser.cookie } });

    expect(anonymous.status).toBe(403);
    expect(denied.status).toBe(403);
    expect(exampleDenied.status).toBe(403);
    expect([anonymous, denied, exampleDenied].map(({ headers }) => headers.get('cache-control'))).toEqual(
      Array(3).fill('private, no-store'),
    );
    expect(requests).toHaveLength(0);

    await auth.pool.query("UPDATE auth_users SET role = 'admin' WHERE id = $1", [userId]);

    const elevated = await browser.call('GET', '/session');

    expect(elevated.data.user).toMatchObject({ role: 'admin' });

    const headers = { cookie: browser.cookie };

    for (const query of [
      'start=1900&limit=999999&service=private',
      'window=100h',
      'feature=private',
      'feature=auth&operation=observability.example',
      'operation=synthetic.unknown',
    ]) {
      const invalid = await fetch(`${origin}${path}?${query}`, { headers });

      expect(invalid.status).toBe(400);
      expect(invalid.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(requests).toHaveLength(0);

    const response = await fetch(`${origin}${path}`, { headers });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(body).not.toContain(syntheticTraceMarker);
    expect(body.match(/\b[a-f0-9]{32}\b/g)?.sort()).toEqual(
      [syntheticFailureTraceId, '2'.repeat(32), '6'.repeat(32), 'd'.repeat(32)].sort(),
    );
    expect(JSON.parse(body)).toMatchObject({
      state: 'ready',
      limited: false,
      backend: {
        groups: [
          { name: 'observability.example', feature: 'observability', count: 2, failureRate: 0.5, p50: 20, p95: 100 },
        ],
        operations: ['observability.example'],
        series: [
          {
            feature: 'observability',
            buckets: [
              ...Array.from({ length: 11 }, () => ({
                at: expect.any(Number),
                metrics: { count: 0, failed: 0, cancelled: 0, failureRate: 0, p50: null, p95: null },
              })),
              {
                at: expect.any(Number),
                metrics: { count: 2, failed: 1, cancelled: 0, failureRate: 0.5, p50: 20, p95: 100 },
              },
            ],
          },
        ],
        failures: [
          {
            key: 'operation observability.example',
            feature: 'observability',
            name: 'observability.example',
            category: 'rejected',
            count: 1,
            at: expect.any(Number),
            traceId: syntheticFailureTraceId,
          },
        ],
      },
      usage: {
        failures: expect.arrayContaining([
          expect.objectContaining({ name: 'telemetry_example', traceId: 'd'.repeat(32) }),
          expect.objectContaining({ name: 'onboarding.goal', traceId: '2'.repeat(32) }),
          expect.objectContaining({ name: 'accounts list', traceId: '6'.repeat(32) }),
        ]),
        groups: [
          { name: 'telemetry_example', feature: 'observability', count: 2, failureRate: 0.5, p50: 121, p95: 121 },
          { name: 'onboarding.goal', feature: 'onboarding', count: 2, failureRate: 0.5, p50: 121, p95: 121 },
          { name: 'onboarding.finished', feature: 'onboarding', count: 1 },
          { name: 'onboarding.opened', feature: 'onboarding', count: 1 },
          { name: 'accounts list', feature: 'runtime', kind: 'agent', count: 2, failureRate: 0.5, p50: 121, p95: 121 },
        ],
      },
    });
    const perQuery = traceOperations.length + 1;

    expect(requests).toHaveLength(perQuery);
    expect(requests.filter(({ url }) => url.searchParams.get('query.serviceName') === 'realtime')).toHaveLength(1);

    for (const request of requests) {
      expect(request.authorization).toBe(authorization);
      expect(request.url.pathname).toBe('/api/v3/traces');
      const params = request.url.searchParams;

      if (params.get('query.serviceName') === 'realtime') {
        expect(params.get('query.operationName')).toBe('realtime.operation');
      } else {
        expect(params.get('query.serviceName')).toBe('web-gateway');
      }

      expect(params.get('query.searchDepth')).toBe('100');
      expect(params.get('query.rawTraces')).toBe('true');
      expect(Date.parse(params.get('query.startTimeMax')!) - Date.parse(params.get('query.startTimeMin')!)).toBe(
        86_400_000,
      );
    }

    const filtered = await fetch(`${origin}${path}?window=1h&operation=observability.example`, {
      headers,
    });

    expect(filtered.status).toBe(200);
    const filteredSnapshot: unknown = await filtered.json();

    expect(filteredSnapshot).toMatchObject({
      backend: { groups: [{ name: 'observability.example', count: 2 }] },
      usage: { groups: [{ name: 'telemetry_example', count: 2 }] },
    });
    const { searchParams } = requests.at(-1)!.url;

    expect(
      Date.parse(searchParams.get('query.startTimeMax')!) - Date.parse(searchParams.get('query.startTimeMin')!),
    ).toBe(3_600_000);

    const matching = await fetch(`${origin}${path}?window=1h&feature=observability&operation=observability.example`, {
      headers,
    });

    expect(matching.status).toBe(200);

    mode = 'limited';
    const limited = await fetch(`${origin}${path}?window=6h`, { headers });
    const limitedSnapshot: unknown = await limited.json();

    expect(limited.status).toBe(200);
    expect(limitedSnapshot).toMatchObject({
      state: 'ready',
      limited: true,
      coveredRange: { start: expect.any(Number), end: expect.any(Number) },
      backend: {
        groups: [{ name: 'observability.example', count: 99 }],
        series: [
          {
            feature: 'observability',
            buckets: [
              ...Array.from({ length: 6 }, () => ({ metrics: null })),
              ...Array.from({ length: 5 }, () => ({ metrics: { count: 0 } })),
              { metrics: { count: 99 } },
            ],
          },
        ],
      },
    });
    expect(JSON.stringify(limitedSnapshot)).not.toContain(syntheticTraceMarker);
    mode = 'data';

    const example = await fetch(`${origin}${path}/example`, { headers });

    expect(example.status).toBe(204);

    await auth.pool.query("UPDATE auth_users SET role = 'user' WHERE id = $1", [userId]);

    const revoked = await fetch(`${origin}${path}`, { headers });

    expect(revoked.status).toBe(403);
    expect(requests).toHaveLength(perQuery * 4);

    const regular = await browser.call('GET', '/session');

    expect(regular.data.user).not.toHaveProperty('role');
  });

  it('keeps local-agent sessions outside the dashboard even for an admin account', async () => {
    const { browser, userId } = await auth.signup();

    await auth.pool.query("UPDATE auth_users SET role = 'admin' WHERE id = $1", [userId]);

    await auth.pool.query(
      `UPDATE auth_sessions SET sess = jsonb_set(sess, '{passport,user,method}', '"local-agent"')
       WHERE sess->'passport'->'user'->>'id' = $1`,
      [userId],
    );

    const response = await fetch(`${origin}${path}`, { headers: { cookie: browser.cookie } });

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const session = await browser.call('GET', '/session');

    expect(session.data).toMatchObject({ access: 'full', method: 'local-agent' });
    expect(session.data.user).not.toHaveProperty('role');
  });

  it('distinguishes disabled, empty and failed queries without exposing upstream details', async () => {
    const { browser, userId } = await auth.signup();

    await auth.pool.query("UPDATE auth_users SET role = 'admin' WHERE id = $1", [userId]);

    const headers = { cookie: browser.cookie };
    const disabled = await fetch(`${auth.origin}${path}`, { headers });
    const disabledBody: unknown = await disabled.json();

    expect(disabled.status).toBe(200);
    expect(disabled.headers.get('cache-control')).toBe('private, no-store');
    expect(disabledBody).toEqual({ state: 'disabled' });

    mode = 'empty';
    const empty = await fetch(`${origin}${path}`, { headers });
    const emptyBody: unknown = await empty.json();

    expect(empty.status).toBe(200);
    expect(emptyBody).toEqual({
      state: 'ready',
      limited: false,
      backend: { groups: [], failures: [], operations: [], series: [] },
      usage: { groups: [], failures: [] },
    });

    for (const failureMode of ['error', 'partial', 'oversize'] as const) {
      mode = failureMode;
      const failure = await fetch(`${origin}${path}`, { headers });
      const failureBody: unknown = await failure.json();

      expect(failure.status).toBe(502);
      expect(failure.headers.get('cache-control')).toBe('private, no-store');
      expect(failureBody).toEqual({ state: 'query_error' });
    }
  });
});
