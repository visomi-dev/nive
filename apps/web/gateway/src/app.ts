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
import express, { Router, static as serveStatic, type RequestHandler, type Express } from 'express';

import type { ApiModule, EmbeddedAuthentication } from './api-module';
import type { SiteModule } from './site-module';
import type { ApplicationModule } from './application-module';
import { pageErrors } from './page-errors';
import { hasHost, registerOriginRoutes, type WebOrigins } from './web-origins';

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

  registerSecurity(app, options);

  if (options.origins) {
    registerOriginRoutes(app, options.origins, options.auth?.googleEnabled === true, options.entryDirectory);
  }

  // This namespace never falls through to authentication or website rendering.
  const publicFiles = Router();

  publicFiles.use((request, response, next) => {
    try {
      decodeURIComponent(request.path);
    } catch {
      response.status(400).set('cache-control', 'no-store').json({ error: 'request_invalid' });

      return;
    }

    next();
  });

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
  app.use('/static', markHttpOperation('site.asset'), publicFiles);

  app.use((request, response, next) => {
    let path: string;

    try {
      path = decodeURIComponent(request.path).toLowerCase();
    } catch {
      return errors(new HttpError(400, 'request_invalid'), request, response, next);
    }

    if (path.endsWith('.map')) {
      response.status(404).json({ error: 'not_found' });

      return;
    }

    if (/\/system-errors(?:\/|$)/.test(path)) {
      return errors(new HttpError(404, 'not_found'), request, response, next);
    }

    next();
  });

  registerTelemetry(app, options);

  if (options.auth) {
    // Public assets and error documents remain available during an authentication outage.
    const authentication = Router();

    const matchAuthenticationPath: RequestHandler = (request, _response, next) => {
      const appPath = /^\/app(?:\/|$)/i.test(request.path);
      const workerAsset =
        /^\/app\/(?:en|es)\/(?:index\.csr\.html|ngsw\.json|ngsw-worker\.js|app-shell-worker\.js)$/.test(request.path);

      if (appPath && !workerAsset) {
        next();
      } else {
        next('router');
      }
    };

    authentication.use(matchAuthenticationPath, options.auth.middleware);
    app.use(authentication);
  }

  app.use(
    '/api',
    options.api.createApp({
      basePath: '/api',
      authMode: 'managed',
      errorMode: 'inherited',
      helmetMode: 'inherited',
      auth: options.auth,
      observability: options.observability,
      ...(supportsVault && options.backupObjects ? { backupObjects: options.backupObjects } : {}),
    }),
  );

  if (options.application) {
    const application = options.application.createApp({
      observability: options.observability,
      errorMode: 'inherited',
      helmetMode: 'inherited',
      ...(options.trustProxy ? { trustProxy: options.trustProxy } : {}),
      origins: options.origins,
      authContext: (request) => ({
        available: Boolean(options.auth?.snapshot),
        session: options.auth?.snapshot?.(request) ?? null,
      }),
    });

    // Preserve /app in the URL for Angular's localized assets and SSR manifest.
    app.use((request, response, next) => {
      if (request.path === '/app' || request.path.startsWith('/app/')) {
        application(request, response, next);
      } else {
        next();
      }
    });
  }

  // Public pages must never turn missing API or future application routes into site responses.
  app.use((request, response, next) => {
    if (/^\/(?:api|app)(?:\/|$)/i.test(request.path)) {
      return errors(new HttpError(404, 'not_found'), request, response, next);
    }

    next();
  });

  if (options.site) {
    app.use(
      markHttpOperation('site.asset'),
      serveStatic(options.site.clientDirectory, { index: false, redirect: false }),
    );
    app.use(markHttpOperation('site.page'), options.site.handler);
  }

  app.use(markHttpOperation('site.unmatched'), (request, response, next) =>
    errors(new HttpError(404, 'not_found'), request, response, next),
  );

  if ((options.errorMode ?? 'managed') === 'managed') {
    app.use(errors);
  }

  return app;
}

function registerSecurity(app: Express, options: GatewayOptions): void {
  if (options.trustProxy) {
    app.set('trust proxy', options.trustProxy);
  }

  if (options.observability) {
    app.use(httpObservability(options.observability), markHttpOperation('site.unmatched'));
    app.use('/app', markHttpOperation('app.render'));
    app.use('/api', markHttpOperation('api.unmatched'));
  }

  if ((options.helmetMode ?? 'managed') !== 'managed') {
    return;
  }

  const headers = securityHeaders();
  const applicationPolicy = {
    nonce: true,
    wasm: true,
    google: options.auth?.googleEnabled === true,
  };
  const applicationHeaders = securityHeaders(applicationPolicy);
  const vaultHeaders =
    options.origins &&
    securityHeaders({
      nonce: true,
      wasm: true,
      vault: { migrationOrigin: options.origins.main },
    });

  app.use((request, response, next) => {
    if (vaultHeaders && request.get('host') === new URL(options.origins!.vault).host) {
      return vaultHeaders(request, response, next);
    }

    if (!options.origins && (request.path === '/app' || request.path.startsWith('/app/'))) {
      return applicationHeaders(request, response, next);
    }

    return headers(request, response, next);
  });
}

function registerTelemetry(app: Express, options: GatewayOptions): void {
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
    const main = options.origins?.main;

    app.use((request, response, next) =>
      main && !hasHost(request, main) ? next() : browserTelemetry.context(request, response, next),
    );
    app.use('/telemetry', browserTelemetry.router);
  }

  // Disabled capture must not produce a failed resource request on every page.
  app.get('/telemetry/config', (_request, response) =>
    response.set('cache-control', 'no-store').json({ enabled: false }),
  );
}
