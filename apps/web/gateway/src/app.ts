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
import { vaultDocumentReturn } from './document-paths';
import { pageErrors } from './page-errors';
import {
  accountDocument,
  handoffRoutes,
  hasHost,
  publicAuthApi,
  publicAuthDocument,
  rejectForeignOrigin,
  vaultDocument,
  type WebOrigins,
} from './web-origins';

type GatewayOptions = {
  api: ApiModule;
  origins?: WebOrigins;
  entryDirectory?: string;
  visits?: VisitAnalytics;
  backupObjects?: BackupObjects;
  site?: SiteModule;
  authApplication?: ApplicationModule;
  accountApplication?: ApplicationModule;
  vaultApplication?: ApplicationModule;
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
    app.use(httpObservability(options.observability, isSyncActivityRequest), markHttpOperation('site.unmatched'));
  }

  const { origins } = options;
  const site = Router();
  const auth = Router();
  const account = Router();
  const vault = Router();

  registerHostPolicies({ site, auth, account, vault }, options);

  // This namespace never falls through to authentication or website rendering.
  const publicFiles = Router();

  if (options.accountApplication && options.origins) {
    publicFiles.use(
      '/brand',
      serveStatic(`${options.accountApplication.clientDirectory}/en/brand`, {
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
  for (const router of [site, auth, account, vault]) {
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

  const createApi = (surface?: 'auth' | 'app' | 'vault') =>
    options.api.createApp({
      surface,
      basePath: '/api',
      authMode: 'managed',
      errorMode: 'inherited',
      helmetMode: 'inherited',
      auth: options.auth,
      observability: options.observability,
      trustProxy: options.trustProxy,
      ...(supportsVault && options.backupObjects ? { backupObjects: options.backupObjects } : {}),
    });

  const vaultApi = createApi(origins ? 'vault' : undefined);

  if (origins) {
    const authApi = createApi('auth');
    const accountApi = createApi('app');

    auth.use((request, response, next) => {
      if (publicAuthApi(request.method, request.path)) {
        return authApi(request, response, next);
      }

      if (/^\/(?:auth|api|socket\.io)(?:\/|$)/i.test(request.path)) {
        response.status(404).set('cache-control', 'no-store').json({ error: 'not_found' });

        return;
      }

      next();
    });
    account.use('/api', markHttpOperation('api.unmatched'), (request, response, next) =>
      isAccountApi(request.method, request.path) || /^\/admin\/observability(?:\/|$)/.test(request.path)
        ? accountApi(request, response, next)
        : response.status(404).json({ error: 'not_found' }),
    );

    auth.get(['/', '/en', '/es', '/en/', '/es/'], (request, response) =>
      response.redirect(302, `/${request.path.startsWith('/es') ? 'es' : 'en'}/auth/sign-in`),
    );
    vault.get(/^\/(en|es)\/security\/devices\/review$/, (request, response) =>
      response.redirect(302, origins.app + request.originalUrl),
    );
    vault.get(/^\/(en|es)\/auth\//, (request, response, next) => {
      if (publicAuthDocument(request.path)) {
        response.set('cache-control', 'no-store').redirect(302, origins.auth + request.originalUrl);

        return;
      }

      next();
    });
  }

  vault.use('/api', markHttpOperation('api.unmatched'), (request, response, next) =>
    !origins || isVaultApi(request.method, request.path)
      ? vaultApi(request, response, next)
      : response.status(404).json({ error: 'not_found' }),
  );
  vault.use('/socket.io', (_request, response) => response.sendStatus(404));

  if (origins) {
    account.get(/^\/(en|es)\/security\/passkeys\/?$/, (request, response) =>
      response
        .set('cache-control', 'no-store')
        .redirect(302, `${origins.vault}/${request.path.split('/')[1]}/vault/passkeys`),
    );
  }

  registerAngular(auth, account, vault, options);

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
      handler(request, response, next, {
        authOrigin: origins?.auth,
        siteOrigin: origins?.site,
        vaultOrigin: origins?.vault,
      }),
    );
  }

  app.use(routeHost({ site, auth, account, vault }, origins));

  app.use((request, response, next) => errors(new HttpError(404, 'not_found'), request, response, next));

  if ((options.errorMode ?? 'managed') === 'managed') {
    app.use(errors);
  }

  return app;
}

type HostRouters = { site: Router; auth: Router; account: Router; vault: Router };

function registerHostPolicies({ site, auth, account, vault }: HostRouters, options: GatewayOptions): void {
  const { origins } = options;

  if ((options.helmetMode ?? 'managed') === 'managed') {
    site.use(securityHeaders());
    auth.use(securityHeaders({ nonce: true, vault: {}, google: options.auth?.googleEnabled === true }));
    account.use(securityHeaders({ nonce: true, vault: {} }));
    vault.use(securityHeaders({ nonce: true, wasm: true, vault: {} }));
  }

  if (!origins) {
    return;
  }

  auth.use(rejectForeignOrigin(origins.auth));
  vault.use(rejectForeignOrigin(origins.vault));

  account.use(rejectForeignOrigin(origins.app));
  const handoff = { directory: options.entryDirectory };

  handoffRoutes(account, origins, 'app', handoff);
  handoffRoutes(auth, origins, 'auth', handoff);
  handoffRoutes(vault, origins, 'vault', handoff);
}

function registerAngular(auth: Router, account: Router, vault: Router, options: GatewayOptions): void {
  const surfaces = [
    [auth, 'auth', options.authApplication],
    [account, 'app', options.accountApplication],
    [vault, 'vault', options.vaultApplication ?? (options.origins ? undefined : options.accountApplication)],
  ] as const;

  for (const [router, surface, module] of options.origins ? surfaces : [surfaces[2]]) {
    if (!module) {
      continue;
    }

    const application = module.createApp({
      observability: options.observability,
      errorMode: 'inherited',
      helmetMode: 'inherited',
      ...(options.trustProxy ? { trustProxy: options.trustProxy } : {}),
      ...(options.origins ? { origins: options.origins, surface } : {}),
      requiresSession: (path) => {
        if (surface === 'auth') {
          return false;
        }

        if (/^\/(en|es)\/?$/.test(path)) {
          return true;
        }

        // The invite view saves its secret fragment locally before navigating to auth.
        return surface === 'app'
          ? accountDocument(path)
          : vaultDocument(path) && !/\/(?:household\/invite|vault\/(?:change-proof|google-confirm))\/?$/.test(path);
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

    if (surface === 'auth') {
      const signInPaths = /^\/(en|es)\/auth\/sign-in(?:\/(?:password|other))?\/?$/;

      documents.get(signInPaths, (request, response, next) => {
        if (options.auth?.snapshot?.(request)?.access !== 'full') {
          return next();
        }

        const lang = request.path.split('/')[1];
        const requested = typeof request.query['returnTo'] === 'string' ? request.query['returnTo'] : '';
        const localized = vaultDocumentReturn(requested.startsWith(`/${lang}/`) ? requested : `/${lang}${requested}`);
        const path = localized.split(/[?#]/, 1)[0];
        const returnTo = accountDocument(path) || vaultDocument(path) ? localized : `/${lang}/home`;

        return response
          .set('cache-control', 'no-store')
          .redirect(302, `/handoff/send?${new URLSearchParams({ lang, returnTo })}`);
      });
    }

    documents.use(application);
    router.use(markHttpOperation('app.render'), (request, response, next) => {
      const localized = /^\/(?:en|es)(?:\/|$)/.test(request.path);

      if (request.path !== '/' && !localized) {
        return next();
      }

      const asset = localized && /\.[a-z0-9]+$/i.test(request.path);

      if (!angularPath(surface, request.path, asset)) {
        return next();
      }

      return (asset ? application : documents)(request, response, next);
    });
  }
}

function angularPath(surface: 'auth' | 'app' | 'vault', path: string, asset: boolean): boolean {
  const worker = /\/(?:index\.csr\.html|ngsw\.json|ngsw-worker\.js|app-shell-worker\.js)$/.test(path);

  if (surface === 'vault') {
    return !accountDocument(path);
  }

  if (worker) {
    return false;
  }

  if (surface === 'auth') {
    return asset || publicAuthDocument(path);
  }

  return !vaultDocument(path) && !publicAuthDocument(path) && !/^\/(en|es)\/passkey\//.test(path);
}

function routeHost({ site, auth, account, vault }: HostRouters, origins?: WebOrigins): RequestHandler {
  return (request, response, next) => {
    if (!origins) {
      return (/^\/(?:api|app|en|es)(?:\/|$)/i.test(request.path) ? vault : site)(request, response, next);
    }

    const routes = [
      [origins.site, site],
      [origins.auth, auth],
      [origins.app, account],
      [origins.vault, vault],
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

const accountReads = new Set(['/auth/session', '/auth/providers', '/auth/methods', '/auth/sessions']);
const accountWrites = new Set([
  '/auth/change-proof/methods',
  '/auth/change-proof/start',
  '/auth/change-proof/verify',
  '/auth/change-proof/cancel',
  '/auth/logout',
  '/auth/handoff/exchange',
  '/auth/handoff/step-up',
  '/auth/email/change/request',
  '/auth/email/change/verify',
  '/auth/challenges/resend',
  '/auth/password/add',
  '/auth/password/change',
  '/auth/password/remove',
  '/auth/sessions/revoke-others',
  '/auth/device-approval/review',
  '/auth/device-approval/approve',
  '/auth/device-approval/deny',
  '/auth/totp/setup',
  '/auth/totp/confirm',
  '/auth/recovery-codes/regenerate',
]);

function isAccountApi(method: string, path: string): boolean {
  switch (method) {
    case 'GET':
      return accountReads.has(path);
    case 'POST':
      return accountWrites.has(path);
    case 'DELETE':
      return (
        path === '/auth/totp' ||
        /^\/auth\/google\/[a-f0-9-]{36}$/.test(path) ||
        /^\/auth\/sessions\/[\w-]{1,64}$/.test(path)
      );
    default:
      return false;
  }
}

const vaultAuthWrites = new Set([
  '/auth/change-proof/methods',
  '/auth/change-proof/start',
  '/auth/change-proof/verify',
  '/auth/change-proof/cancel',
  '/auth/change-proof/vault/launch',
  '/auth/change-proof/vault/options',
  '/auth/change-proof/vault/verify',
  '/auth/google/account/vault/options',
  '/auth/google/account/vault/verify',
  '/auth/logout',
  '/auth/handoff/exchange',
  '/auth/handoff/issue',
  '/auth/handoff/step-up',
  '/auth/email/request',
  '/auth/email/verify',
  '/auth/challenges/resend',
  '/auth/passkeys/change/start',
  '/auth/passkeys/change/registration/options',
  '/auth/passkeys/change/registration/verify',
  '/auth/passkeys/recovery/request',
  '/auth/passkeys/recovery/resume',
  '/auth/passkeys/recovery/verify',
  '/auth/passkeys/change/replace/checklist',
  '/auth/passkeys/change/replace/start',
  '/auth/passkeys/change/replace/proof',
  '/auth/passkeys/change/replace/registration/options',
  '/auth/passkeys/change/replace/registration/verify',
  '/auth/passkeys/change/replace/commit',
  '/auth/passkeys/change/replace/cancel',
]);

function isVaultApi(method: string, path: string): boolean {
  if (path === '/vault/unlock-passkeys' || path.startsWith('/vault/unlock-passkeys/')) {
    if (method === 'POST') {
      return /^\/vault\/unlock-passkeys\/authentication\/(?:options|verify)\/?$/.test(path);
    }

    if (method === 'PATCH' || method === 'DELETE') {
      return /^\/vault\/unlock-passkeys\/[^/]+\/?$/.test(path);
    }

    return (method === 'GET' || method === 'HEAD') && /^\/vault\/unlock-passkeys\/?$/.test(path);
  }

  if (path.startsWith('/vault/') || path === '/vault' || (method === 'POST' && path === '/telemetry/runtime')) {
    return true;
  }

  if (method === 'POST') {
    return (
      vaultAuthWrites.has(path) ||
      /^\/auth\/passkeys\/combined\/(?:registration|authentication|step-up)\/(?:options|verify)$/.test(path)
    );
  }

  return (
    method === 'GET' &&
    ['/auth/session', '/auth/providers', '/auth/methods', '/auth/passkeys/vault-credentials'].includes(path)
  );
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
