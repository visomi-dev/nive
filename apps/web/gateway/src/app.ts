import type { BackupObjects } from '@visomi-stack/backend-db';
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
import { pageErrors } from './page-errors';
import {
  handoffRoutes,
  hasHost,
  legacyRoutes,
  publicAuthApi,
  publicAuthDocument,
  rejectForeignOrigin,
  type WebOrigins,
} from './web-origins';

type GatewayOptions = {
  api: ApiModule;
  origins?: WebOrigins;
  entryDirectory?: string;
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
  const supportsVault = options.api.vaultApiVersion === 1;
  const app = express();
  const errors = pageErrors(options.site?.clientDirectory);

  app.disable('x-powered-by');

  if (options.trustProxy) {
    app.set('trust proxy', options.trustProxy);
  }

  if (options.observability) {
    app.use(httpObservability(options.observability), markHttpOperation('site.unmatched'));
  }

  const { origins } = options;
  const site = Router();
  const auth = Router();
  const vault = Router();
  const legacy = Router();

  registerHostPolicies({ site, auth, vault, legacy }, options);

  // This namespace never falls through to authentication or website rendering.
  const publicFiles = Router();

  if (options.application && options.origins) {
    publicFiles.use(
      '/brand',
      serveStatic(`${options.application.clientDirectory}/en/brand`, {
        index: false,
        redirect: false,
      }),
    );
  }

  if (options.staticDirectory) {
    publicFiles.use(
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

  publicFiles.use((_request, response) =>
    response.status(404).set('cache-control', 'no-store').json({ error: 'not_found' }),
  );
  for (const router of [site, auth, vault]) {
    router.use('/static', markHttpOperation('site.asset'), publicFiles);
  }

  app.use((request, response, next) => {
    let path: string;

    try {
      path = decodeURIComponent(request.path).toLowerCase();
    } catch {
      response.status(400).set('cache-control', 'no-store').json({ error: 'request_invalid' });

      return;
    }

    if (path.endsWith('.map')) {
      response.status(404).set('cache-control', 'no-store').json({ error: 'not_found' });

      return;
    }

    if (/\/system-errors(?:\/|$)/.test(path)) {
      return errors(new HttpError(404, 'not_found'), request, response, next);
    }

    next();
  });

  site.use((request, response, next) => {
    if (/^\/(?:api|app|auth|socket\.io)(?:\/|$)/i.test(request.path)) {
      return errors(new HttpError(404, 'not_found'), request, response, next);
    }

    next();
  });

  registerTelemetry(site, options);

  const api = options.api.createApp({
    basePath: '/api',
    authMode: 'managed',
    errorMode: 'inherited',
    helmetMode: 'inherited',
    auth: options.auth,
    observability: options.observability,
    trustProxy: options.trustProxy,
    ...(supportsVault && options.backupObjects ? { backupObjects: options.backupObjects } : {}),
  });

  auth.use((request, response, next) => {
    if (publicAuthApi(request.method, request.path)) {
      return api(request, response, next);
    }

    if (/^\/auth(?:\/|$)/i.test(request.path)) {
      response.status(404).set('cache-control', 'no-store').json({ error: 'not_found' });

      return;
    }

    next();
  });
  vault.use('/api', markHttpOperation('api.unmatched'), api);
  vault.use('/socket.io', (_request, response) => response.sendStatus(404));

  if (origins) {
    auth.get(['/', '/en', '/es', '/en/', '/es/'], (request, response) =>
      response.redirect(302, `/${request.path.startsWith('/es') ? 'es' : 'en'}/auth/sign-in`),
    );
    vault.get(/^\/(en|es)\/auth\//, (request, response, next) => {
      if (publicAuthDocument(request.path)) {
        response.set('cache-control', 'no-store').redirect(302, origins.auth + request.originalUrl);

        return;
      }

      next();
    });
  }

  registerAngular(auth, vault, options);

  if (options.site) {
    site.use(
      markHttpOperation('site.asset'),
      serveStatic(options.site.clientDirectory, { index: false, redirect: false }),
    );
    const { handler } = options.site;

    site.use(markHttpOperation('site.page'), (request, response, next) =>
      handler(request, response, next, { authOrigin: origins?.auth, siteOrigin: origins?.site }),
    );
  }

  app.use(routeHost({ site, auth, vault, legacy }, origins));

  app.use((request, response, next) => errors(new HttpError(404, 'not_found'), request, response, next));

  if ((options.errorMode ?? 'managed') === 'managed') {
    app.use(errors);
  }

  return app;
}

type HostRouters = { site: Router; auth: Router; vault: Router; legacy: Router };

function registerHostPolicies({ site, auth, vault, legacy }: HostRouters, options: GatewayOptions): void {
  const { origins } = options;

  if ((options.helmetMode ?? 'managed') === 'managed') {
    site.use(securityHeaders());
    auth.use(securityHeaders({ nonce: true, vault: {}, google: options.auth?.googleEnabled === true }));
    vault.use(securityHeaders({ nonce: true, wasm: true, vault: {} }));

    if (origins?.legacy) {
      vault.use((_request, response, next) => {
        response.set('cross-origin-opener-policy', 'same-origin-allow-popups');
        next();
      });
    }

    legacy.use(securityHeaders({ vault: {} }));
  }

  if (!origins) {
    return;
  }

  auth.use(rejectForeignOrigin(origins.auth));
  vault.use(rejectForeignOrigin(origins.vault));
  handoffRoutes(auth, origins.vault, 'auth', options.entryDirectory);
  handoffRoutes(vault, origins.auth, 'vault', options.entryDirectory);
  legacyRoutes(legacy, origins, options.entryDirectory);
}

function registerAngular(auth: Router, vault: Router, options: GatewayOptions): void {
  if (!options.application) {
    return;
  }

  const surfaces = [
    [auth, 'auth'],
    [vault, 'vault'],
  ] as const;

  for (const [router, surface] of options.origins ? surfaces : [surfaces[1]]) {
    const application = options.application.createApp({
      observability: options.observability,
      errorMode: 'inherited',
      helmetMode: 'inherited',
      ...(options.trustProxy ? { trustProxy: options.trustProxy } : {}),
      ...(options.origins ? { origins: options.origins, surface } : {}),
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
    router.use(markHttpOperation('app.render'), (request, response, next) => {
      const localized = /^\/(?:en|es)(?:\/|$)/.test(request.path);

      if (request.path !== '/' && !localized) {
        return next();
      }

      const asset = localized && /\.[a-z0-9]+$/i.test(request.path);
      const worker = /\/(?:index\.csr\.html|ngsw\.json|ngsw-worker\.js|app-shell-worker\.js)$/.test(request.path);
      const authPage = asset || publicAuthDocument(request.path);

      if (surface === 'auth' && (!authPage || worker)) {
        return next();
      }

      return (asset ? application : documents)(request, response, next);
    });
  }
}

function routeHost({ site, auth, vault, legacy }: HostRouters, origins?: WebOrigins): RequestHandler {
  return (request, response, next) => {
    if (!origins) {
      return (/^\/(?:api|app|en|es)(?:\/|$)/i.test(request.path) ? vault : site)(request, response, next);
    }

    const routes = [
      [origins.site, site],
      [origins.auth, auth],
      [origins.vault, vault],
      [origins.legacy, legacy],
    ] as const;
    const match = routes.find(([origin]) => hasHost(request, origin));
    const apex = hasHost(request, origins.apex);

    // Railway uses this exact internal hostname for its startup probe.
    if (
      request.method === 'GET' &&
      request.path === '/healthz' &&
      (match || apex || hasHost(request, 'http://healthcheck.railway.app'))
    ) {
      response.sendStatus(200);

      return;
    }

    if (apex) {
      response.redirect(301, origins.site + request.originalUrl);

      return;
    }

    if (!match || request.host !== request.get('host')) {
      response.status(421).set('cache-control', 'no-store').json({ error: 'request_invalid' });

      return;
    }

    return match[1](request, response, next);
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
