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

function applicationDocument(
  html: string,
  locale: string,
  nonce: string,
  { origin, runtimeOrigin }: ServerOptions,
): string {
  const base = `/app/${locale}/`;
  const runtime = runtimeOrigin ? `<meta name="web-runtime-origin" content="${runtimeOrigin}">` : '';
  const site = origin ? `<meta name="web-site-origin" content="${origin}">` : '';

  return html
    .replace(/<base [^>]*>/i, site + runtime)
    .replaceAll(/(<(?:script|link)\b[^>]*?\s(?:src|href)=")(?![\w-]+:|\/|#)([^"]+)"/gi, `$1${base}$2"`)
    .replaceAll('__VISOMI_CSP_NONCE__', nonce);
}

export type ServerOptions = {
  observability?: Observability;
  origin?: string;
  runtimeOrigin?: string;
  errorMode?: 'managed' | 'inherited';
  helmetMode?: 'managed' | 'inherited';
  trustProxy?: string[] | 1;
  authContext?: (request: Request) => AuthRenderContext;
  requiresSession?: (path: string) => boolean;
};

function protectedRedirect(request: Request, auth: AuthRenderContext, options: ServerOptions): string | undefined {
  if (auth.session?.access === 'full' || !options.requiresSession?.(request.path)) {
    return undefined;
  }

  const locale = request.path.split('/')[2];
  const path = auth.session ? authDestination(auth.session) : '/auth/sign-in';
  const query = new URLSearchParams();

  if (path === '/auth/sign-in') {
    const returnTo = safeReturnTo(request.originalUrl, `/app/${locale}/`);

    if (returnTo) {
      query.set('returnTo', returnTo);
    }
  }

  return `/app/${locale}${path}${query.size ? `?${query}` : ''}`;
}

export function createAngularApp(clientDirectory: string, options: ServerOptions) {
  const app = express();
  const proxyPolicy = createSsrProxyPolicy({
    ...process.env,
    VAULT_ORIGIN: options.origin ?? process.env['SITE_ORIGIN'],
  });
  // Angular hashes the shell in the service worker manifest. Use stable bytes per process.
  const shellNonce = randomBytes(32).toString('base64');
  const splitShell = async (locale: string) => {
    const shell = await readFile(resolve(clientDirectory, locale, 'index.csr.html'), 'utf8');

    return applicationDocument(shell, locale, shellNonce, options);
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
    app.use(securityHeaders({ nonce: true, wasm: true, vault: {} }));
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

  app.get(['/app', '/app/'], (_request, response) => response.redirect(302, '/app/en/'));

  app.get(/^\/app\/(en|es)\/ngsw\.json$/, async (request, response) => {
    const locale = request.params[0];
    const contents = await readFile(resolve(clientDirectory, locale, 'ngsw.json'), 'utf8');
    const manifest = JSON.parse(contents);
    const shell = await splitShell(locale);

    manifest.hashTable[manifest.index] = createHash('sha1').update(shell).digest('hex');

    return response.set('cache-control', 'no-cache').json(manifest);
  });

  app.get(/^\/app\/(en|es)\/index\.csr\.html$/, async (request, response, next) => {
    if (request.get('sec-fetch-dest') !== 'empty') {
      return next();
    }

    const locale = request.params[0];
    const shell = await splitShell(locale).catch((error: NodeJS.ErrnoException) => {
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

  app.use('/app', (request, response, next) => {
    // The preceding guard validates encoding; HTML must pass through Angular and nonce substitution.
    if (decodeURIComponent(request.path).toLowerCase().endsWith('.html')) {
      next();

      return;
    }

    serveAssets(request, response, next);
  });

  app.get(/^\/app\/(?:en|es)\/.*\.[a-zA-Z0-9]+$/, (request, response, next) => {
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
    if (!/^\/app\/(?:en|es)(?:\/|$)/.test(request.path)) {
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

    const configuredOrigin = options.origin;
    const host = configuredOrigin && new URL(configuredOrigin).hostname;
    const auth = options.authContext?.(request) ?? { available: false, session: null };

    const redirect = protectedRedirect(request, auth, options);

    if (redirect) {
      const [, locale, ...segments] = request.path.slice(1).split('/');

      // A document redirect cannot save a private fragment. Bootstrap on the vault
      // origin so the client guard can keep it in this tab before leaving for sign-in.
      if (isWorkspacePath(`/${segments.join('/')}`)) {
        const shell = await splitShell(locale);

        response
          .type('html')
          .set('cache-control', 'private, no-store, no-transform')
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
        siteOrigin: options.origin,
      })
      .then(async (rendered) => {
        if (!rendered) {
          next();

          return;
        }

        // The edge must not add its own scripts, which would receive this page's nonce.
        rendered.headers.set(
          'cache-control',
          rendered.headers.get('cache-control') === 'private, no-store'
            ? 'private, no-store, no-transform'
            : 'no-store, no-transform',
        );

        rendered.headers.delete('etag');
        const nonce = response.locals['cspNonce'] as string | undefined;

        if (nonce && rendered.headers.get('content-type')?.includes('text/html')) {
          // Angular also stamps the build-time nonce into its early hydration bootstrap script.
          const html = await rendered.text();
          const headers = new Headers(rendered.headers);

          headers.delete('content-length');
          const locale = request.path.split('/')[2];
          const document = applicationDocument(html, locale, nonce, options);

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
