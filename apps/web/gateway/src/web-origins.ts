import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';

import type { RequestHandler, Router } from 'express';

export type WebOrigins = { site: string; auth: string; vault: string; apex?: string; legacy?: string };

export function webOrigins(environment: NodeJS.ProcessEnv, port: number): WebOrigins {
  const local = (subdomain: string) => `http://${subdomain}.nive.localhost:${port}`;
  const required = (key: string, subdomain: string) => {
    const value = environment[key]?.trim();

    if (value) {
      return checkedOrigin(value);
    }

    if (environment['NODE_ENV'] === 'production') {
      throw new Error('gateway_configuration_invalid');
    }

    return checkedOrigin(local(subdomain));
  };
  const optional = (key: string) => {
    const value = environment[key]?.trim();

    return value ? checkedOrigin(value) : undefined;
  };
  const site = required('SITE_ORIGIN', 'www');
  const auth = required('AUTH_ORIGIN', 'app');
  const vault = required('VAULT_ORIGIN', 'vault');
  const apex = optional('APEX_ORIGIN');
  const legacy = optional('LEGACY_ORIGIN');
  const urls = [site, auth, vault, apex, legacy].filter((url) => url !== undefined);

  if (new Set(urls.map((url) => url.hostname)).size !== urls.length || auth.protocol !== vault.protocol) {
    throw new Error('gateway_configuration_invalid');
  }

  return { site: site.origin, auth: auth.origin, vault: vault.origin, apex: apex?.origin, legacy: legacy?.origin };
}

function checkedOrigin(value: string): URL {
  const url = new URL(value);
  const loopback = url.hostname.endsWith('.localhost');

  if (url.origin !== value || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))) {
    throw new Error('gateway_configuration_invalid');
  }

  return url;
}

export function hasHost(request: IncomingMessage, origin?: string): boolean {
  return (
    origin !== undefined &&
    request.headers.host === new URL(origin).host &&
    request.rawHeaders.filter((name, index) => index % 2 === 0 && name.toLowerCase() === 'host').length === 1
  );
}

export function publicAuthDocument(path: string): boolean {
  return /^\/(?:en|es)\/auth\/(?:sign-in(?:\/(?:password|verify))?|sign-up(?:\/password)?|verify-email|forgot-password|reset-password|google\/verify-email|recovery(?:\/verify)?|device-approval)\/?$/.test(
    path,
  );
}

const publicReads = new Set(['/auth/session', '/auth/providers']);
const publicWrites = new Set([
  '/auth/logout',
  '/auth/handoff/issue',
  '/auth/passkeys/registration/options',
  '/auth/passkeys/registration/verify',
  '/auth/passkeys/authentication/options',
  '/auth/passkeys/authentication/verify',
  '/auth/password/sign-in',
  '/auth/password/sign-up',
  '/auth/password/verify',
  '/auth/password/reset/request',
  '/auth/password/reset/complete',
  '/auth/email/request',
  '/auth/email/verify',
  '/auth/challenges/resend',
  '/auth/google/start',
  '/auth/google/complete',
  '/auth/google/email/verify',
  '/auth/recovery/request',
  '/auth/recovery/verify',
  '/auth/device-approval/request',
  '/auth/device-approval/status',
  '/auth/device-approval/cancel',
  '/auth/device-approval/consume',
]);

export function publicAuthApi(method: string, path: string): boolean {
  return (method === 'GET' && publicReads.has(path)) || (method === 'POST' && publicWrites.has(path));
}

export function rejectForeignOrigin(origin: string): RequestHandler {
  return (request, response, next) => {
    if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      response.status(403).set('cache-control', 'no-store').json({ error: 'csrf_invalid' });

      return;
    }

    next();
  };
}

const retireWorker = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const scope = self.registration.scope;
    for (const key of await caches.keys()) {
      if (key.startsWith('ngsw:' + new URL(scope).pathname)) await caches.delete(key);
    }
    await self.registration.unregister();
    for (const client of await self.clients.matchAll({ type: 'window' })) {
      if (client.url.startsWith(scope)) await client.navigate(client.url);
    }
  })());
});`;

export function legacyRoutes(router: Router, origins: WebOrigins, directory?: string) {
  router.get('/vault-migration', (request, response) => {
    const spanish = request.query['lang'] === 'es';
    const language = spanish ? 'es' : 'en';

    response.set('cross-origin-opener-policy', 'unsafe-none');
    document(
      response,
      origins.vault,
      '/vault-migration/migration.js',
      language,
      `<h1>${spanish ? 'Copia tu bóveda' : 'Copy your vault'}</h1>
      <p>${spanish ? 'Abre tu bóveda y elige copiar los datos de este navegador.' : 'Open your vault and choose to copy this browser’s data.'}</p>
      <a href="${origins.vault}/${language}/vault">${spanish ? 'Abre tu bóveda' : 'Open your vault'}</a>`,
    );
  });

  if (directory) {
    router.get('/vault-migration/migration.js', (_request, response) =>
      response.set('cache-control', 'no-store').sendFile(join(directory, 'migration.js')),
    );
  }

  router.get(/^\/app\/(?:en|es)\/(?:app-shell-worker|ngsw-worker)\.js$/, (_request, response) =>
    response.set('cache-control', 'no-store').type('js').send(retireWorker),
  );

  router.use((request, response) => {
    const suffix = request.originalUrl.slice(request.path.length);
    const app = /^\/app(?:\/|$)/i.test(request.path);
    const path = app ? request.path.slice(4) || '/' : request.path;

    if (/^\/auth\/google(?:\/(?:start|return))?\/?$/.test(path)) {
      const language = request.query['lang'] === 'es' ? 'es' : 'en';

      response.redirect(301, `${origins.auth}/${language}/auth/sign-in`);

      return;
    }

    const auth = publicAuthDocument(path) || /^\/auth(?:\/|$)/i.test(path);
    const api = /^\/(?:api|socket\.io)(?:\/|$)/i.test(path);

    const destination = app || api ? origins.vault : origins.site;

    response.redirect(301, `${auth ? origins.auth : destination}${path}${suffix}`);
  });
}

export function handoffRoutes(router: Router, peer: string, side: 'auth' | 'vault', directory?: string) {
  router.get(side === 'auth' ? '/handoff/send' : ['/handoff/start', '/handoff/return'], (request, response) =>
    document(response, peer, '/handoff/entry.js', request.query['lang']),
  );

  if (directory) {
    router.get('/handoff/entry.js', (_request, response) =>
      response.set('cache-control', 'no-store').sendFile(join(directory, 'entry.js')),
    );
  }
}

function document(
  response: Parameters<RequestHandler>[1],
  peer: string,
  script: string,
  language: unknown,
  content = '',
): void {
  response
    .type('html')
    .set('cache-control', 'no-store')
    .send(
      `<!doctype html><html lang="${language === 'es' ? 'es' : 'en'}"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="peer-origin" content="${peer}"><link rel="icon" href="data:,"><title>Nive</title>
    <main>${content}</main><script type="module" src="${script}"></script></html>`,
    );
}
