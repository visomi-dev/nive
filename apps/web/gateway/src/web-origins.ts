import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';

import type { RequestHandler, Router } from 'express';

export type WebOrigins = { site: string; auth: string; app: string; vault: string; apex?: string; legacy?: string };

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
  const auth = required('AUTH_ORIGIN', 'auth');
  const app = required('APP_ORIGIN', 'app');
  const vault = required('VAULT_ORIGIN', 'vault');
  const apex = optional('APEX_ORIGIN');
  const legacy = optional('LEGACY_ORIGIN');
  const urls = [site, auth, app, vault, apex, legacy].filter((url) => url !== undefined);

  if (
    new Set(urls.map((url) => url.hostname)).size !== urls.length ||
    auth.protocol !== vault.protocol ||
    app.protocol !== auth.protocol
  ) {
    throw new Error('gateway_configuration_invalid');
  }

  return {
    site: site.origin,
    auth: auth.origin,
    app: app.origin,
    vault: vault.origin,
    apex: apex?.origin,
    legacy: legacy?.origin,
  };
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
  return /^\/(?:en|es)\/auth\/(?:sign-in(?:\/(?:password|verify))?|sign-up(?:\/password)?|verify-email|forgot-password|reset-password|google\/verify-email|recovery(?:\/(?:verify|enroll))?|reauthenticate|passkeys\/enroll|google\/link|device-approval)\/?$/.test(
    path,
  );
}

const publicReads = new Set(['/auth/session', '/auth/providers', '/auth/methods']);
const publicWrites = new Set([
  '/auth/logout',
  '/auth/handoff/issue',
  '/auth/reauth/password/start',
  '/auth/reauth/password/complete',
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
  '/auth/recovery/password',
  '/auth/recovery/password/complete',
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

    const account = accountDocument(path);

    if (account && path.endsWith('/security') && request.query['sample'] === 'vault-backup') {
      response.redirect(301, origins.vault + path.replace(/security$/, 'vault/pairing') + suffix);

      return;
    }

    if (account) {
      response.redirect(301, origins.app + path + suffix);

      return;
    }

    const destination = app || api ? origins.vault : origins.site;

    response.redirect(301, `${auth ? origins.auth : destination}${path}${suffix}`);
  });
}

export function accountDocument(path: string): boolean {
  return /^\/(?:en|es)\/(?:account|security(?:\/(?:passkeys|password|google|totp|recovery-codes|sessions|devices\/review))?|admin\/observability)\/?$/.test(
    path,
  );
}

export function vaultDocument(path: string): boolean {
  return /^\/(?:en|es)\/(?:home|personal|household(?:\/invite)?|welcome(?:\/agent)?|vault(?:\/(?:unlock|pairing|passkeys))?|db-example(?:\/vault)?)\/?$/.test(
    path,
  );
}

export function handoffRoutes(
  router: Router,
  origins: WebOrigins,
  surface: 'auth' | 'app' | 'vault',
  directory?: string,
) {
  if (surface === 'auth') {
    router.get('/handoff/send', (request, response) => {
      const language = request.query['lang'] === 'es' ? 'es' : 'en';
      const target = typeof request.query['returnTo'] === 'string' ? request.query['returnTo'] : '';
      const to = request.query['to'];
      const path = target.split(/[?#]/, 1)[0];
      const fallback = to === 'vault' && !accountDocument(path);
      const destination = vaultDocument(path) || fallback ? 'vault' : 'app';

      if (to !== 'app' && to !== 'vault') {
        return redirectHandoff(response, origins[destination], '/handoff/start', { lang: language, returnTo: target });
      }

      const metadata = `<meta name="handoff-target" content="${destination}">`;

      return document(response, origins[destination], '/handoff/entry.js', language, metadata);
    });

    router.get('/handoff/return', (request, response) => {
      const language = request.query['lang'] === 'es' ? 'es' : 'en';
      const destination = request.query['to'] === 'vault' ? 'vault' : 'app';

      return redirectHandoff(response, origins[destination], '/handoff/return', { lang: language });
    });
  } else {
    router.get('/handoff/send', (request, response) => {
      const language = request.query['lang'] === 'es' ? 'es' : 'en';
      const target = typeof request.query['returnTo'] === 'string' ? request.query['returnTo'] : '';

      return redirectHandoff(response, origins.auth, '/handoff/send', {
        lang: language,
        to: surface,
        returnTo: target,
      });
    });

    router.get(['/handoff/start', '/handoff/return'], (request, response) =>
      document(
        response,
        origins.auth,
        '/handoff/entry.js',
        request.query['lang'],
        `<meta name="handoff-target" content="${surface}">`,
      ),
    );
  }

  if (directory) {
    router.get('/handoff/entry.js', (_request, response) =>
      response.set('cache-control', 'no-store').sendFile(join(directory, 'entry.js')),
    );
  }
}

function redirectHandoff(
  response: Parameters<RequestHandler>[1],
  origin: string,
  path: string,
  query: Record<string, string>,
): void {
  // The browser carries the fragment to the new origin without sending it to the redirect endpoint.
  const target = new URL(path, origin);

  target.search = new URLSearchParams(query).toString();
  response.set('cache-control', 'no-store').redirect(303, target.href);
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
