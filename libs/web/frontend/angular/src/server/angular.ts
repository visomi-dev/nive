import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { AngularNodeAppEngine, writeResponseToNodeResponse } from '@angular/ssr/node';
import express, { Router, static as serveStatic } from 'express';
import type { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

import { type AuthRenderContext } from '../auth/session/models';
import { destination as authDestination, safeReturnTo } from '../auth/session/navigation';
import { isWorkspacePath } from '../auth/session/workspace-return';

import { createSsrProxyPolicy } from './ssr-proxy-policy';
import { createSsrRequest } from './ssr-request';

import {
  type Observability,
  HttpError,
  httpErrorHandler,
  httpObservability,
  markHttpOperation,
  securityHeaders,
  setHttpOperation,
} from '@visomi-stack/web-backend-shared';

function shellPolicy(shell: string, nonce?: string): string {
  // Authorize any inline CLI bootstrap by content.
  const scripts = [...shell.matchAll(/<script\b[^>]*>([^]*?)<\/script>/gi)]
    .map((match) => match[1])
    .filter(Boolean)
    .map((script) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`);

  return [
    "default-src 'none'",
    nonce ? "base-uri 'none'" : "base-uri 'self'",
    "connect-src 'self'",
    "font-src 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "img-src 'self' data:",
    "manifest-src 'self'",
    ["script-src 'self' 'wasm-unsafe-eval'", ...(nonce ? [`'nonce-${nonce}'`] : []), ...scripts].join(' '),
    nonce ? `style-src 'self' 'nonce-${nonce}'` : "style-src 'self' 'unsafe-inline'",
    "worker-src 'self'",
  ].join('; ');
}

type Origins = { site: string; auth: string; app: string; vault: string };

function splitDocument(
  html: string,
  locale: string,
  nonce: string,
  { origins, surface, passkeyEntry }: { origins: Origins; surface: 'auth' | 'app' | 'vault'; passkeyEntry?: boolean },
): string {
  // base-uri forbids <base>. Resolve CLI asset URLs and provide Angular's router base separately.
  const base = `/${locale}/`;
  const metadata = [
    ['web-surface', surface],
    ['web-passkey-entry', passkeyEntry ? 'enabled' : ''],
    ['web-site-origin', origins.site],
    ['web-auth-origin', origins.auth],
    ['web-app-origin', origins.app],
    ['web-vault-origin', origins.vault],
  ]
    .filter(([, value]) => value)
    .map(([name, value]) => `<meta name="${name}" content="${value}">`)
    .join('');

  return html
    .replace(/<base [^>]*>/i, metadata)
    .replaceAll(/(<(?:script|link)\b[^>]*?\s(?:src|href)=")(?![\w-]+:|\/|#)([^"]+)"/gi, `$1${base}$2"`)
    .replaceAll('__VISOMI_CSP_NONCE__', nonce);
}

export type ServerOptions = {
  observability?: Observability;
  origins?: Origins;
  surface?: 'auth' | 'app' | 'vault';
  passkeyEntry?: boolean;
  errorMode?: 'managed' | 'inherited';
  helmetMode?: 'managed' | 'inherited';
  trustProxy?: string[] | 1;
  authContext?: (request: Request) => AuthRenderContext;
  requiresSession?: (path: string) => boolean;
};

function protectedRedirect(request: Request, auth: AuthRenderContext, options: ServerOptions): string | undefined {
  if (!options.origins || auth.session?.access === 'full' || !options.requiresSession?.(request.path)) {
    return undefined;
  }

  const locale = request.path.split('/')[1];
  const path = auth.session ? authDestination(auth.session) : '/auth/sign-in';
  const signIn = new URL(`/${locale}${path}`, options.origins.auth);

  if (path === '/auth/sign-in') {
    const returnTo = safeReturnTo(request.originalUrl, `/${locale}/`);

    if (returnTo) {
      signIn.searchParams.set('returnTo', returnTo);
    }
  }

  return signIn.href;
}

function passkeyEntryRedirect(request: Request, auth: AuthRenderContext, options: ServerOptions): string | undefined {
  if (
    !options.passkeyEntry ||
    !options.origins ||
    (auth.session && auth.session.access !== 'anonymous') ||
    !/^\/(en|es)\/auth\/sign-in\/?$/.test(request.path)
  ) {
    return undefined;
  }

  const locale = request.path.split('/')[1];
  const target = new URL(`/${locale}/passkey/sign-in`, options.origins.vault);
  const requested = request.query['returnTo'];
  const returnTo = safeReturnTo(typeof requested === 'string' ? requested : null, `/${locale}/`);

  if (returnTo) {
    target.searchParams.set('returnTo', returnTo);
  }

  return target.href;
}

function documentRedirect(
  request: Request,
  auth: AuthRenderContext,
  options: ServerOptions,
  surface: NonNullable<ServerOptions['surface']>,
): string | undefined {
  const signIn = surface === 'auth' ? passkeyEntryRedirect(request, auth, options) : undefined;

  return signIn ?? protectedRedirect(request, auth, options);
}

export function createAngularApp(
  clientDirectory: string,
  defaultSurface: 'auth' | 'app' | 'vault',
  options: ServerOptions,
) {
  const app = express();
  const surface = options.surface ?? defaultSurface;
  const proxyPolicy = createSsrProxyPolicy({
    ...process.env,
    VAULT_ORIGIN: options.origins?.[surface] ?? process.env['VAULT_ORIGIN'],
  });
  // The worker caches the CSR document and its CSP as one response. Keep its bytes stable
  // for the manifest hash. SSR documents use their own fresh per-response nonces.
  const shellNonce = options.origins && randomBytes(32).toString('base64');
  const splitShell = async (locale: string) => {
    const shell = await readFile(resolve(clientDirectory, locale, 'index.csr.html'), 'utf8');

    return splitDocument(shell, locale, shellNonce!, {
      origins: options.origins!,
      surface,
      passkeyEntry: options.passkeyEntry,
    });
  };
  let engine: AngularNodeAppEngine | undefined;

  app.disable('x-powered-by');

  if (options.trustProxy) {
    app.set('trust proxy', options.trustProxy);
  }

  if (options.observability) {
    app.use(httpObservability(options.observability), markHttpOperation('app.render'));
  }

  if ((options.helmetMode ?? 'managed') === 'managed') {
    app.use(securityHeaders({ nonce: true, wasm: surface === 'vault' }));
  }

  app.use((request, response, next) => {
    let path: string;

    try {
      path = decodeURIComponent(request.path).toLowerCase();
    } catch {
      response.status(400).json({ error: 'request_invalid' });

      return;
    }

    if (path.endsWith('.map')) {
      response.status(404).json({ error: 'not_found' });

      return;
    }

    next();
  });

  app.use('/static/brand', serveStatic(resolve(clientDirectory, 'en/brand'), { index: false, redirect: false }));

  app.get('/', (_request, response) => response.redirect(302, '/en/'));

  app.get(/^\/(en|es)\/ngsw\.json$/, async (request, response, next) => {
    if (!options.origins || surface !== 'vault') {
      return next();
    }

    const locale = request.params[0];
    const contents = await readFile(resolve(clientDirectory, locale, 'ngsw.json'), 'utf8');
    const manifest = JSON.parse(contents);
    const shell = await splitShell(locale);

    manifest.hashTable[manifest.index] = createHash('sha1').update(shell).digest('hex');

    return response.set('cache-control', 'no-cache').json(manifest);
  });

  app.get(/^\/(en|es)\/index\.csr\.html$/, async (request, response, next) => {
    if (surface !== 'vault' || request.get('sec-fetch-dest') !== 'empty') {
      return next();
    }

    const locale = request.params[0];
    const shell = await (
      options.origins ? splitShell(locale) : readFile(resolve(clientDirectory, locale, 'index.csr.html'), 'utf8')
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });

    if (shell === undefined) {
      return response.status(404).set('cache-control', 'no-store').json({ error: 'not_found' });
    }

    return response
      .type('html')
      .set('cache-control', 'no-cache')
      .set('content-security-policy', shellPolicy(shell, shellNonce))
      .send(shell);
  });

  const serveAssets = serveStatic(clientDirectory, {
    index: false,
    redirect: false,
    setHeaders: (response, path) => {
      if (/\/(?:ngsw\.json|ngsw-worker\.js|app-shell-worker\.js)$/.test(path)) {
        response.setHeader('cache-control', 'no-cache');
      }
    },
  });

  app.use((request, response, next) => {
    // The preceding guard validates encoding; HTML must pass through Angular and nonce substitution.
    if (decodeURIComponent(request.path).toLowerCase().endsWith('.html')) {
      next();

      return;
    }

    serveAssets(request, response, next);
  });

  app.get(/^\/(?:en|es)\/.*\.[a-zA-Z0-9]+$/, (request, response, next) => {
    // Keep Angular's index document alias and the service worker endpoints on their existing paths.
    if (/\/(?:index(?:\.csr)?\.html|ngsw\.json|ngsw-worker\.js|app-shell-worker\.js)$/.test(request.path)) {
      return next();
    }

    setHttpOperation(response, 'site.asset');

    return response.status(404).set('cache-control', 'no-store').json({ error: 'not_found' });
  });

  const key = randomBytes(32);
  const limits = {
    windowMs: 60_000,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_request, _response, next) => next(new HttpError(429, 'rate_limited')),
    logger: { error: () => undefined, warn: () => undefined },
  } satisfies Parameters<typeof rateLimit>[0];

  const documents = Router();

  documents.use((request, response, next) => {
    if (!/^\/(?:en|es)(?:\/|$)/.test(request.path)) {
      next('router');

      return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.set('allow', 'GET, HEAD');
      next(new HttpError(405, 'method_not_allowed'));

      return;
    }

    const destination = request.get('sec-fetch-dest');
    const mode = request.get('sec-fetch-mode');
    // Service workers forward documents with an empty destination. Firefox also rewrites the mode.
    const documentMode = mode === 'navigate' || mode === 'same-origin';
    const forwardedNavigation = destination === 'empty' && documentMode && request.get('accept')?.includes('text/html');

    if (destination && !forwardedNavigation && !['document', 'frame', 'iframe'].includes(destination)) {
      next('router');

      return;
    }

    if (!request.accepts('html')) {
      next('router');

      return;
    }

    next();
  });

  documents.use(
    rateLimit({
      ...limits,
      limit: 60,
      // Scope transient counters without retaining the client's network address.
      keyGenerator: (request) =>
        createHmac('sha256', key)
          .update(ipKeyGenerator(request.ip ?? 'unknown'))
          .digest('hex'),
    }),
    rateLimit({ ...limits, limit: 600, keyGenerator: () => 'ssr' }),
  );

  documents.use(async (request, response, next) => {
    if (proxyPolicy && !proxyPolicy.accepts(request)) {
      next(new HttpError(400, 'request_invalid'));

      return;
    }

    const configuredOrigin = options.origins?.[surface];
    const host = configuredOrigin && new URL(configuredOrigin).hostname;
    const auth = options.authContext?.(request) ?? { available: false, session: null };

    const redirect = documentRedirect(request, auth, options, surface);

    if (redirect) {
      const [, locale, ...segments] = request.path.split('/');

      // A document redirect cannot save a private fragment. Bootstrap on the vault
      // origin so the client guard can keep it in this tab before leaving for sign-in.
      if (surface === 'vault' && isWorkspacePath(`/${segments.join('/')}`)) {
        const shell = await splitShell(locale);

        response
          .type('html')
          .set('cache-control', 'private, no-store')
          .set('content-security-policy', shellPolicy(shell, shellNonce))
          .send(shell);

        return;
      }

      response.set('cache-control', 'no-store').redirect(302, redirect);

      return;
    }

    engine ??= new AngularNodeAppEngine({
      ...proxyPolicy?.engineOptions,
      ...(host ? { allowedHosts: [host] } : {}),
    });

    engine
      .handle(createSsrRequest(request, proxyPolicy?.engineOptions.trustProxyHeaders), {
        auth,
        origins: options.origins,
        surface,
        passkeyEntry: options.passkeyEntry,
      })
      .then(async (rendered) => {
        if (!rendered) {
          next();

          return;
        }

        rendered.headers.set(
          'cache-control',
          rendered.headers.get('cache-control') === 'private, no-store' ? 'private, no-store' : 'no-store',
        );

        if (options.origins) {
          const target = rendered.headers.get('location');

          if (surface !== 'auth' && target && /^\/(?:en|es)\/auth\//.test(target)) {
            // Angular can reach the local wildcard while resolving a guard's cross-host redirect.
            response.set('cache-control', 'no-store').redirect(302, options.origins.auth + target);

            return;
          }

          if (surface === 'auth' && target && /^\/(en|es)\/account$/.test(target)) {
            const locale = target.split('/')[1];

            rendered.headers.set('location', `/handoff/send?lang=${locale}&returnTo=${encodeURIComponent(target)}`);
          }
        }

        rendered.headers.delete('etag');
        const nonce = response.locals['cspNonce'] as string | undefined;

        if (nonce && rendered.headers.get('content-type')?.includes('text/html')) {
          // Angular also stamps the build-time nonce into its early hydration bootstrap script.
          const html = await rendered.text();
          const headers = new Headers(rendered.headers);

          headers.delete('content-length');
          const locale = request.path.split('/')[1];
          const document = options.origins
            ? splitDocument(html, locale, nonce, {
                origins: options.origins,
                surface,
                passkeyEntry: options.passkeyEntry,
              })
            : html.replaceAll('__VISOMI_CSP_NONCE__', nonce);

          rendered = new Response(document, {
            status: rendered.status,
            statusText: rendered.statusText,
            headers,
          });
        }

        await writeResponseToNodeResponse(rendered, response);
      })
      .catch(next);
  });

  app.use(documents);

  if ((options.errorMode ?? 'managed') === 'managed') {
    app.use(httpErrorHandler);
  }

  return app;
}
