import { once } from 'node:events';
import { request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { initializeObservability } from '@visomi-stack/web-backend-shared';
import type { RequestHandler } from 'express';
import { expect, it, vi } from 'vitest';

import { createGatewayApp } from './app';

const origins = {
  site: 'https://www.example.test',
  auth: 'https://auth.example.test',
  app: 'https://app.example.test',
  vault: 'https://vault.example.test',
  apex: 'https://example.test',
};
const host = (value: string) => new URL(value).host;

const api: RequestHandler = (input, response) => response.json({ path: input.path });
const documents: RequestHandler = (input, response) => response.send(input.path);
const directives = (headers: IncomingHttpHeaders) =>
  String(headers['content-security-policy'])
    .split(';')
    .map((part) => part.trim());

it('routes the shared app and the exact-origin runtime through the gateway', async () => {
  const spans = new InMemorySpanExporter();
  const records: string[] = [];
  const observability = initializeObservability({
    service: 'web-gateway',
    version: 'test',
    spanExporter: spans,
    destination: { write: (record) => records.push(record) },
  });
  const site = createGatewayApp({
    observability,
    origins,
    api: { createApp: () => api, authConfig: vi.fn(), createAuthentication: vi.fn() },
    application: { createApp: () => documents, clientDirectory: '/synthetic' },
  }).listen(0, '127.0.0.1');

  await once(site, 'listening');

  const { port } = site.address() as AddressInfo;
  const call = (origin: string, path: string, headers?: { origin?: string }, method = 'GET') =>
    new Promise<{ status?: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) =>
      request({ host: '127.0.0.1', port, path, method, headers: { host: host(origin), ...headers } }, (response) => {
        response.setEncoding('utf8');

        let body = '';

        response.on('data', (chunk: string) => (body += chunk));
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
      })
        .on('error', reject)
        .end(),
    );

  try {
    await expect(call(origins.site, '/app/es/home')).resolves.toMatchObject({ status: 200, body: '/app/es/home' });

    await expect(call(origins.vault, '/es/home?returnTo=%2Faccount')).resolves.toMatchObject({
      status: 302,
      headers: { location: 'https://www.example.test/app/es/home?returnTo=%2Faccount' },
    });

    await expect(call(origins.site, '/en/security/devices/review?requestId=synthetic')).resolves.toMatchObject({
      status: 302,
      headers: { location: '/app/en/security/devices/review?requestId=synthetic' },
    });

    const beforeProbes = { spans: spans.getFinishedSpans().length, records: records.length };

    for (const origin of [origins.site, origins.vault, origins.apex, 'http://healthcheck.railway.app']) {
      await expect(call(origin, '/healthz')).resolves.toMatchObject({ status: 200 });
    }

    expect(spans.getFinishedSpans()).toHaveLength(beforeProbes.spans);
    expect(records).toHaveLength(beforeProbes.records);

    await expect(call('https://unknown.example.test', '/healthz')).resolves.toMatchObject({ status: 421 });

    expect(spans.getFinishedSpans().slice(beforeProbes.spans)).toMatchObject([
      { name: 'http.request', attributes: { operation: 'site.unmatched' } },
    ]);

    await expect(call(origins.apex, '/es/')).resolves.toMatchObject({
      status: 301,
      headers: { location: `${origins.site}/es/` },
    });

    for (const path of ['/api', '/api/', '/api//', '/api/openapi.json', '/API/OpenAPI.json/']) {
      await expect(call(origins.site, path)).resolves.toMatchObject({ status: 404 });
    }

    await expect(call(origins.auth, '/es/unknown')).resolves.toMatchObject({ status: 404 });

    await expect(call(origins.app, '/es/account', undefined, 'POST')).resolves.toMatchObject({ status: 404 });

    await expect(call(origins.vault, '/es/app-shell-worker.js')).resolves.toMatchObject({
      status: 200,
      body: expect.stringContaining('self.registration.unregister()'),
    });

    await expect(call(origins.site, '/api/auth/session', { origin: origins.vault })).resolves.toMatchObject({
      status: 403,
    });

    await expect(call(origins.vault, '/api/auth/session', { origin: origins.site })).resolves.toMatchObject({
      status: 403,
    });

    await expect(call(origins.vault, '/api/auth/session', { origin: origins.vault })).resolves.toMatchObject({
      status: 200,
      body: '{"path":"/auth/session"}',
    });

    await expect(call(origins.vault, '/api/auth/providers', { origin: origins.vault })).resolves.toMatchObject({
      status: 404,
    });

    const vault =
      '/vault/tenants/11111111-1111-4111-8111-111111111111/scopes/22222222-2222-4222-8222-222222222222/domains/private-resources';

    for (const [method, operation, status] of [
      ['GET', '/devices/household/self', 200],
      ['GET', '/devices/household', 404],
      ['POST', '/devices/household/self', 404],
      ['POST', '/payment-reminders', 200],
    ] as const) {
      await expect(
        call(origins.vault, `/api${vault}${operation}`, { origin: origins.vault }, method),
      ).resolves.toMatchObject({ status });
    }

    await expect(call(origins.vault, '/api/auth/session', { origin: origins.vault }, 'PUT')).resolves.toMatchObject({
      status: 404,
    });

    const exportedCount = spans.getFinishedSpans().length;
    const callback = await call(
      origins.site,
      '/api/auth/google/callback?code=SYNTHETIC_OAUTH_CODE&state=SYNTHETIC_OAUTH_STATE',
    );

    expect(callback.status).toBe(200);
    expect(callback.headers).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    expect(callback.body).toBe('{"path":"/auth/google/callback"}');
    expect(records.length).toBeGreaterThan(0);
    expect(records.join('')).not.toContain('SYNTHETIC_OAUTH');
    const callbackSpans = spans.getFinishedSpans().slice(exportedCount);

    expect(callbackSpans).toHaveLength(1);
    expect(JSON.stringify(callbackSpans.map(({ attributes, events }) => ({ attributes, events })))).not.toContain(
      'SYNTHETIC_OAUTH',
    );

    const document = await call(origins.site, '/app/en/home');
    const publicPage = await call(origins.site, '/');
    const appPolicy = directives(document.headers);
    const sitePolicy = directives(publicPage.headers);

    for (const policy of [appPolicy, sitePolicy]) {
      expect(policy).toEqual(
        expect.arrayContaining(["frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'"]),
      );
    }

    expect(appPolicy.find((part) => part.startsWith('script-src '))).toMatch(
      /^script-src 'self' 'nonce-[\w+/]{43}=' 'wasm-unsafe-eval'$/,
    );
    expect(sitePolicy.find((part) => part.startsWith('script-src '))).toBe("script-src 'self'");
  } finally {
    await new Promise<void>((resolve, reject) => site.close((error) => (error ? reject(error) : resolve())));

    await observability.shutdown();
  }
});
