import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';

import { securityHeaders } from '@visomi-stack/web-backend-shared';
import type { Express, RequestHandler } from 'express';

export type WebOrigins = { main: string; vault: string };

export function webOrigins(environment: NodeJS.ProcessEnv, port: number): WebOrigins {
  const mainSetting = environment['AUTH_ORIGIN']?.trim();
  const main = checkedOrigin(nonEmpty(mainSetting) ?? `http://localhost:${port}`);
  const vaultSetting = environment['VAULT_ORIGIN']?.trim();
  const local = main.hostname === 'localhost' || main.hostname === '127.0.0.1';
  const defaultVault = local
    ? `${main.protocol}//vault.localhost${main.port ? `:${main.port}` : ''}`
    : 'https://vault.nive.visomi.dev';
  const vault = checkedOrigin(nonEmpty(vaultSetting) ?? defaultVault);
  const allowedHosts = environment['NG_ALLOWED_HOSTS']
    ?.split(',')
    .map((host) => host.trim())
    .filter(Boolean);

  if (
    main.hostname === vault.hostname ||
    main.protocol !== vault.protocol ||
    (allowedHosts?.length && [main.hostname, vault.hostname].some((host) => !allowedHosts.includes(host)))
  ) {
    throw new Error('gateway_configuration_invalid');
  }

  return { main: main.origin, vault: vault.origin };
}

function nonEmpty(value: string | undefined) {
  return value?.length ? value : undefined;
}

function checkedOrigin(value: string): URL {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1'].includes(url.hostname) || url.hostname.endsWith('.localhost');

  if (url.origin !== value || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))) {
    throw new Error('gateway_configuration_invalid');
  }

  return url;
}

export function hasHost(request: IncomingMessage, origin: string): boolean {
  return (
    request.headers.host === new URL(origin).host &&
    request.rawHeaders.filter((name, index) => index % 2 === 0 && name.toLowerCase() === 'host').length === 1
  );
}

const mainAuthPaths = new Set([
  'GET /api/auth/session',
  'POST /api/auth/google/start',
  'POST /api/auth/google/complete',
  'POST /api/auth/google/email/verify',
]);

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

const notFound: RequestHandler = (_request, response) => {
  response.status(404).set('cache-control', 'no-store').json({ error: 'not_found' });
};

function publicRoutes(origins: WebOrigins, google: boolean): RequestHandler {
  return (request, response, next) => {
    const isApp = /^\/app(?:\/|$)/i.test(request.path);
    const isApi = /^\/api(?:\/|$)/i.test(request.path);

    if (isApp && ['GET', 'HEAD'].includes(request.method)) {
      response.set('cache-control', 'no-store');

      if (/^\/app\/(?:en|es)\/(?:app-shell-worker|ngsw-worker)\.js$/.test(request.path)) {
        response.type('js').send(retireWorker);
      } else {
        response.redirect(302, `${origins.vault}${request.originalUrl}`);
      }

      return;
    }

    if (isApp || /^\/socket\.io(?:\/|$)/i.test(request.path)) {
      return notFound(request, response, next);
    }

    if (isApi && !(google && mainAuthPaths.has(`${request.method} ${request.path}`))) {
      return notFound(request, response, next);
    }

    next();
  };
}

export function registerOriginRoutes(app: Express, origins: WebOrigins, google: boolean, entryDirectory?: string) {
  const mainHost = new URL(origins.main).host;
  const vaultHost = new URL(origins.vault).host;
  const migration = securityHeaders({ vault: { embeddedBy: origins.vault } });
  const googleHeaders = securityHeaders({ google: true });
  const vaultEntry = securityHeaders({ vault: {} });
  const publicHost = publicRoutes(origins, google);

  app.use((request, response, next) => {
    const main = hasHost(request, origins.main);
    const vault = hasHost(request, origins.vault);
    const health = request.method === 'GET' && request.path === '/healthz';

    // Railway uses this exact internal hostname for its startup probe.
    if (health && (main || vault || hasHost(request, 'http://healthcheck.railway.app'))) {
      response.sendStatus(200);

      return;
    }

    if ((!main && !vault) || request.host !== (main ? mainHost : vaultHost)) {
      response.status(421).set('cache-control', 'no-store').json({ error: 'request_invalid' });

      return;
    }

    if (main) {
      return publicHost(request, response, next);
    }

    if (
      !/^\/(?:app|api|socket\.io)(?:\/|$)/i.test(request.path) &&
      !/^\/static\/brand\/[a-z0-9-]+\.svg$/.test(request.path) &&
      !(google && /^\/auth\/google\/(?:start|return|entry\.js)$/.test(request.path))
    ) {
      return notFound(request, response, next);
    }

    next();
  });

  app.get('/vault-migration', (request, response) => {
    response.removeHeader('x-frame-options');
    response.removeHeader('cross-origin-resource-policy');

    return migration(request, response, () => {
      document(response, origins.vault, '/vault-migration/migration.js');
    });
  });

  app.get(['/auth/google', '/auth/google/start', '/auth/google/return'], (request, response, next) => {
    const main = request.path === '/auth/google';

    if (!google || !hasHost(request, main ? origins.main : origins.vault)) {
      return notFound(request, response, next);
    }

    return (main ? googleHeaders : vaultEntry)(request, response, () => {
      document(response, main ? origins.vault : origins.main, '/auth/google/entry.js', request.query['lang']);
    });
  });

  if (!entryDirectory) {
    return;
  }

  app.get('/vault-migration/migration.js', (_request, response) => {
    response.sendFile(join(entryDirectory, 'migration.js'));
  });

  if (google) {
    app.get('/auth/google/entry.js', (_request, response) => {
      response.sendFile(join(entryDirectory, 'entry.js'));
    });
  }
}

function document(response: Parameters<RequestHandler>[1], peer: string, script: string, language?: unknown): void {
  const spanish = language === 'es';

  response
    .type('html')
    .set('cache-control', 'no-store')
    .send(
      `<!doctype html><html lang="${spanish ? 'es' : 'en'}"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="peer-origin" content="${peer}"><title>Nive</title>
    <main></main><script type="module" src="${script}"></script></html>`,
    );
}
