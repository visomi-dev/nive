import type { BackupObjects } from '@visomi-stack/backend-db';
import { isSyncActivityRequest } from '@visomi-stack/shared-db';
import {
  type VisitAnalytics,
  HttpError,
  type createBrowserTelemetry,
  httpObservability,
  markHttpOperation,
  securityHeaders,
  type Observability,
} from '@visomi-stack/web-backend-shared';
import express, { Router, static as serveStatic, type RequestHandler } from 'express';

import type { ApiModule, EmbeddedAuthentication } from './api-module';
import type { SiteModule } from './site-module';
import type { ApplicationModule } from './application-module';
import { vaultDocument } from './document-paths';
import { runtimeApi } from './legacy-runtime';
import { pageErrors } from './page-errors';
import { accountDocument, hasHost, publicAuthDocument, rejectForeignOrigin, type WebOrigins } from './web-origins';

type GatewayOptions = {
  api: ApiModule;
  webPush?: Parameters<ApiModule['createApp']>[0]['webPush'];
  paymentReminders?: boolean;
  origins?: WebOrigins;
  visits?: VisitAnalytics;
  backupObjects?: BackupObjects;
  site?: SiteModule;
  application?: ApplicationModule;
  auth?: EmbeddedAuthentication;
  observability?: Observability;
  browserTelemetry?: Pick<ReturnType<typeof createBrowserTelemetry>, 'context' | 'router'>;
  trustProxy?: string[] | 1;
  helmetMode?: 'managed' | 'inherited';
  errorMode?: 'managed' | 'inherited';
  staticDirectory?: string;
};

export function createGatewayApp(options: GatewayOptions) {
  const app = express();
  const site = Router();
  const legacy = Router();
  const { origins } = options;
  const errors = pageErrors(options.site?.clientDirectory);
  const notFound: RequestHandler = (request, response, next) =>
    errors(new HttpError(404, 'not_found'), request, response, next);

  app.disable('x-powered-by');

  if (options.trustProxy) {
    app.set('trust proxy', options.trustProxy);
  }

  if (origins) {
    app.use((request, response, next) => {
      if (
        request.method === 'GET' &&
        request.path === '/healthz' &&
        [origins.site, origins.auth, origins.app, origins.vault, origins.apex, 'http://healthcheck.railway.app'].some(
          (origin) => hasHost(request, origin),
        )
      ) {
        return response.sendStatus(200);
      }

      return next();
    });
  }

  if (options.observability) {
    app.use(httpObservability(options.observability, isSyncActivityRequest), markHttpOperation('site.unmatched'));
  }

  if ((options.helmetMode ?? 'managed') === 'managed') {
    site.use('/app', securityHeaders({ nonce: true, wasm: true, vault: {} }));
    site.use((request, response, next) => {
      if (/^\/app(?:\/|$)/.test(request.path)) {
        return next();
      }

      return publicHeaders(request, response, next);
    });
    legacy.use(publicHeaders);
  }

  app.use((request, response, next) => {
    let path: string;

    try {
      path = decodeURIComponent(request.path).toLowerCase();
    } catch {
      response.status(400).set('cache-control', 'no-store').json({ error: 'request_invalid' });

      return;
    }

    if (path.endsWith('.map') || /\/system-errors(?:\/|$)/.test(path)) {
      return notFound(request, response, next);
    }

    return next();
  });

  const api = options.api.createApp({
    basePath: '/api',
    authMode: 'managed',
    errorMode: 'inherited',
    helmetMode: 'inherited',
    auth: options.auth,
    observability: options.observability,
    trustProxy: options.trustProxy,
    ...(options.webPush ? { webPush: options.webPush, paymentReminders: options.paymentReminders } : {}),
    ...(options.api.vaultApiVersion === 1 && options.backupObjects ? { backupObjects: options.backupObjects } : {}),
  });
  const siteOrigin = origins?.site;

  site.use('/app', (_request, response, next) => {
    response.set('x-robots-tag', 'noindex');
    next();
  });

  site.all(/^\/api\/auth\/google\/callback$/, (_request, response, next) => {
    response.set({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    next();
  });

  if (siteOrigin) {
    site.use(['/api', '/app'], rejectForeignOrigin(siteOrigin));
    // The API index and its OpenAPI document are not part of the public site.
    site.use(/^\/api\/*(?:openapi\.json\/*)?$/i, notFound);

    legacy.use('/api', (request, response, next) => {
      if (!hasHost(request, origins.vault) || !runtimeApi(request.method, request.path)) {
        return next();
      }

      if (request.get('origin') !== origins.vault) {
        return response.status(403).set('cache-control', 'no-store').json({ error: 'csrf_invalid' });
      }

      return api(request, response, next);
    });

    legacy.get(/^\/(?:app\/)?(?:(?:en|es)\/)?(?:app-shell-worker|ngsw-worker)\.js$/, (_request, response) =>
      response.type('js').set('cache-control', 'no-store').send(retireWorker),
    );
    legacy.get(/.*/, (request, response, next) => {
      if (request.method !== 'GET' || !legacyDocument(request.path)) {
        return next();
      }

      return response
        .set('cache-control', 'no-store')
        .redirect(302, `${siteOrigin}/app${request.originalUrl.split('#', 1)[0]}`);
    });
  }

  site.use('/api', markHttpOperation('api.unmatched'), api);
  // Published runtimes construct this approval URL from the returned review origin.
  site.get(/^\/(?:en|es)\/security\/devices\/review$/, (request, response) =>
    response.set('cache-control', 'no-store').redirect(302, `/app${request.originalUrl.split('#', 1)[0]}`),
  );
  registerAngular(site, options);
  site.use(/^\/(?:api|app|auth|socket\.io)(?=\/|$)/i, notFound);
  registerPublicAssets(site, options, notFound);
  registerTelemetry(site, options);

  site.get('/download/nive.mcpb', markHttpOperation('site.asset'), (_request, response) =>
    response
      .set('cache-control', 'no-store')
      .redirect(302, 'https://github.com/visomi-dev/nive/releases/latest/download/nive.mcpb'),
  );

  if (options.site) {
    site.use(
      markHttpOperation('site.asset'),
      serveStatic(options.site.clientDirectory, { index: false, redirect: false }),
    );
    const { handler } = options.site;

    site.use(markHttpOperation('site.page'), (request, response, next) =>
      handler(request, response, next, { siteOrigin }),
    );
  }

  app.use(routeHost(site, legacy, origins));
  app.use(notFound);

  if ((options.errorMode ?? 'managed') === 'managed') {
    app.use(errors);
  }

  return app;
}

const publicHeaders = securityHeaders({ vault: {} });
const localEntry = /^\/(?:en|es)(?:\/?|\/passkey\/(?:sign-in|sign-up|recovery)\/?|\/vault\/offline\/?)$/;

function legacyDocument(path: string): boolean {
  return (
    path === '/' || localEntry.test(path) || publicAuthDocument(path) || accountDocument(path) || vaultDocument(path)
  );
}

const retireWorker = `
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  await self.registration.unregister();
  const windows = await self.clients.matchAll({ type: 'window' });
  for (const client of windows) {
    void client.navigate(client.url).catch(() => undefined);
  }
})()));
`;

function registerAngular(site: Router, options: GatewayOptions): void {
  const module = options.application;

  if (!module) {
    return;
  }

  const application = module.createApp({
    origin: options.origins?.site,
    runtimeOrigin: options.origins?.vault,
    observability: options.observability,
    errorMode: 'inherited',
    helmetMode: 'inherited',
    trustProxy: options.trustProxy,
    requiresSession: (path) => {
      const document = path.slice('/app'.length);

      return (
        (accountDocument(document) || vaultDocument(document)) &&
        !/\/(?:household\/invite|vault\/(?:change-proof|google-confirm))\/?$/.test(document)
      );
    },
    authContext: (request) => ({
      available: Boolean(options.auth?.snapshot),
      session: options.auth?.snapshot?.(request) ?? null,
    }),
  });
  const documents = Router();

  if (options.auth?.middleware.length) {
    documents.use(options.auth.middleware);
  }

  documents.use(application);
  site.use(markHttpOperation('app.render'), (request, response, next) => {
    if (!/^\/app(?:\/|$)/.test(request.path)) {
      return next();
    }

    const asset = /\.[a-z0-9]+$/i.test(request.path);

    return (asset ? application : documents)(request, response, next);
  });
}

function registerPublicAssets(site: Router, options: GatewayOptions, notFound: RequestHandler): void {
  const files = Router();

  if (options.application) {
    files.use(
      '/brand',
      serveStatic(`${options.application.clientDirectory}/en/brand`, { index: false, redirect: false }),
    );
  }

  if (options.staticDirectory) {
    files.use(
      serveStatic(options.staticDirectory, {
        index: false,
        redirect: false,
        dotfiles: 'ignore',
        maxAge: '1y',
        immutable: true,
        setHeaders: (response) => response.setHeader('cross-origin-resource-policy', 'cross-origin'),
      }),
    );
  }

  files.use(notFound);
  site.use('/static', markHttpOperation('site.asset'), files);
}

function routeHost(site: Router, legacy: Router, origins?: WebOrigins): RequestHandler {
  return (request, response, next) => {
    if (!origins) {
      return site(request, response, next);
    }

    const shared = hasHost(request, origins.site);
    const former = [origins.auth, origins.app, origins.vault].some((origin) => hasHost(request, origin));
    const apex = hasHost(request, origins.apex);

    if (apex && request.method === 'GET') {
      return response.redirect(301, origins.site + request.originalUrl.split('#', 1)[0]);
    }

    if ((!shared && !former) || request.host !== request.get('host')) {
      return response.status(421).set('cache-control', 'no-store').json({ error: 'request_invalid' });
    }

    return (shared ? site : legacy)(request, response, next);
  };
}

function registerTelemetry(app: Router, options: GatewayOptions): void {
  app.use('/telemetry', markHttpOperation('observability.browser.intake'));
  app.use('/telemetry/visits', markHttpOperation('observability.visits'));

  if (options.visits) {
    app.use('/telemetry/visits', options.visits.router);
  }

  app.get('/telemetry/visits/config', (_request, response) =>
    response.set('cache-control', 'no-store').json({ enabled: false }),
  );

  const browserTelemetry = options.browserTelemetry;

  if (browserTelemetry) {
    app.use(browserTelemetry.context);
    app.use('/telemetry', browserTelemetry.router);
  }

  // Disabled capture must not produce a failed resource request on every page.
  app.get('/telemetry/config', (_request, response) =>
    response.set('cache-control', 'no-store').json({ enabled: false }),
  );
}
