import '@angular/compiler';

import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as nodeRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type * as AngularSsr from '@angular/ssr/node';
import { createAngularApp } from '@nive/web-angular/server/angular';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { initializeObservability } from '@visomi-stack/web-backend-shared';
import { Router } from 'express';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { createGatewayApp } from '../../src/app';

const { render } = vi.hoisted(() => ({ render: vi.fn<(request: Request) => Promise<Response>>() }));

vi.mock('@angular/ssr/node', async (importOriginal) => {
  const original = await importOriginal<typeof AngularSsr>();

  return {
    ...original,
    AngularNodeAppEngine: class {
      handle = render;
    },
  };
});

const locales = ['en', 'es'] as const;
const origins = {
  site: 'https://www.example.test',
  auth: 'https://auth.example.test',
  app: 'https://app.example.test',
  vault: 'https://vault.example.test',
};
const spans = new InMemorySpanExporter();
const logs: string[] = [];
const telemetry = initializeObservability({
  service: 'web-gateway',
  version: '0.0.1',
  destination: { write: (line) => logs.push(line) },
  spanExporter: spans,
});
let directory: string | undefined;
let server: Server;

beforeAll(async () => {
  const clientDirectory = await mkdtemp(join(tmpdir(), 'gateway-localized-assets-'));

  directory = clientDirectory;

  for (const locale of locales) {
    await mkdir(join(clientDirectory, locale));

    await writeFile(join(clientDirectory, locale, 'chunk-existing.js'), '// synthetic chunk');
  }

  await writeFile(join(clientDirectory, 'es', 'ngsw-worker.js'), '// synthetic worker');

  const application = (surface: 'auth' | 'app' | 'vault') => ({
    clientDirectory,
    createApp: (options: Parameters<typeof createAngularApp>[2]) => createAngularApp(clientDirectory, surface, options),
  });

  render.mockImplementation(async (incoming) => {
    if (new URL(incoming.url).pathname.endsWith('/nope-AAAA.js')) {
      throw new Error('synthetic_renderer_failure');
    }

    return new Response('<html><body>Synthetic document</body></html>', { headers: { 'content-type': 'text/html' } });
  });
  server = createGatewayApp({
    api: { createApp: () => Router(), authConfig: vi.fn(), createAuthentication: vi.fn() },
    origins,
    authApplication: application('auth'),
    accountApplication: application('app'),
    vaultApplication: application('vault'),
    observability: telemetry,
  }).listen(0, '127.0.0.1');

  await once(server, 'listening');
});

afterAll(async () => {
  if (server) {
    server.closeAllConnections();

    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }

  await telemetry.shutdown();

  if (directory) {
    await rm(directory, { recursive: true, force: true });
  }
});

function request(surface: 'auth' | 'app' | 'vault', path: string, method = 'GET') {
  const { port } = server.address() as AddressInfo;

  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const outgoing = nodeRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: { host: new URL(origins[surface]).host, accept: 'text/html' },
      },
      (incoming) => {
        let body = '';

        incoming.setEncoding('utf8');
        incoming.on('data', (chunk) => (body += chunk));
        incoming.on('end', () => resolve({ status: incoming.statusCode!, headers: incoming.headers, body }));
        incoming.on('error', reject);
      },
    );

    outgoing.on('error', reject);
    outgoing.end();
  });
}

it.each([
  ['auth', '/auth/reauthenticate'],
  ['app', '/index.html'],
  ['vault', '/household/invite'],
] as const)('returns localized asset misses on the %s host', async (surface, document) => {
  render.mockClear();
  spans.reset();
  logs.length = 0;

  for (const locale of locales) {
    const path = `/${locale}/nope-AAAA.js?private=synthetic_private_query`;
    const missing = await request(surface, path);

    expect(missing.status).toBe(404);
    expect(missing.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(missing.body)).toEqual({ error: 'not_found' });

    const head = await request(surface, path, 'HEAD');

    expect(head.status).toBe(404);
    expect(head.headers['cache-control']).toBe('no-store');
    expect(head.headers['content-type']).toBe(missing.headers['content-type']);
    expect(head.body).toBe('');

    const existing = await request(surface, `/${locale}/chunk-existing.js`);

    expect(existing.status).toBe(200);
    expect(existing.body).toBe('// synthetic chunk');
  }

  expect(render).not.toHaveBeenCalled();
  const misses = spans.getFinishedSpans().filter((span) => span.attributes['http.response.status_code'] === 404);

  expect(misses.map((span) => span.attributes['operation'])).toEqual(Array(4).fill('site.asset'));
  expect(JSON.stringify(misses.map((span) => span.attributes))).not.toMatch(/nope-AAAA|synthetic_private_query/);
  expect(logs.join('')).not.toMatch(/nope-AAAA|synthetic_private_query/);

  const rendered = await request(surface, `/es${document}`);

  expect(rendered.status).toBe(200);
  expect(rendered.body).toContain('Synthetic document');
});

it('preserves sign-in redirects, worker delivery, and server errors', async () => {
  const redirect = await request('app', '/es/account');

  expect(redirect.status).toBe(302);
  expect(redirect.headers.location).toBe(`${origins.auth}/es/auth/sign-in?returnTo=%2Faccount`);

  const worker = await request('vault', '/es/ngsw-worker.js');

  expect(worker.status).toBe(200);
  expect(worker.headers['cache-control']).toBe('no-cache');
  expect(worker.body).toBe('// synthetic worker');

  render.mockRejectedValueOnce(new Error('synthetic_real_document_failure'));
  const failure = await request('auth', '/en/auth/reauthenticate');

  expect(failure.status).toBe(500);
  expect(JSON.parse(failure.body)).toEqual({ error: 'internal_error' });
});
