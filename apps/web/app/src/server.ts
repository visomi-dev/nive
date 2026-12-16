import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { AngularNodeAppEngine, createNodeRequestHandler, writeResponseToNodeResponse } from '@angular/ssr/node';
import express, { Router, static as serveStatic } from 'express';
import type { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

import type { AuthRenderContext } from './app/auth/session/models';
import { createSsrProxyPolicy } from './ssr-proxy-policy';
import { createSsrRequest } from './ssr-request';

import {
  type Observability,
  type createBrowserTelemetry,
  HttpError,
  httpErrorHandler,
  httpObservability,
  markHttpOperation,
  securityHeaders,
} from '@visomi-stack/web-backend-shared';

export const clientDirectory = resolve(import.meta.dirname, '../browser');

function shellPolicy(shell: string): string {
  // Authorize Angular CLI's inline stylesheet loader by content, without authorizing the SSR placeholder.
  const scripts = [...shell.matchAll(/<script\b[^>]*>([^]*?)<\/script>/gi)]
    .map((match) => match[1])
    .filter(Boolean)
    .map((script) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`);

  return [
    "default-src 'none'",
    "base-uri 'self'",
    "connect-src 'self'",
    "font-src 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "img-src 'self' data:",
    ["script-src 'self' 'wasm-unsafe-eval'", ...scripts].join(' '),
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self'",
  ].join('; ');
}

export function createApp(
  options: {
    observability?: Observability;
    browserTelemetry?: Pick<ReturnType<typeof createBrowserTelemetry>, 'context' | 'router'>;
    errorMode?: 'managed' | 'inherited';
    helmetMode?: 'managed' | 'inherited';
    trustProxy?: string[] | 1;
    authContext?: (request: Request) => AuthRenderContext;
  } = {},
) {
  const app = express();
  const proxyPolicy = createSsrProxyPolicy(process.env);
  let engine: AngularNodeAppEngine | undefined;

  app.disable('x-powered-by');

  if (options.trustProxy) {
    app.set('trust proxy', options.trustProxy);
  }

  if (options.observability) {
    app.use(httpObservability(options.observability), markHttpOperation('app.render'));
    app.use('/telemetry', markHttpOperation('observability.browser.intake'));
    app.use('/telemetry/visits', markHttpOperation('observability.visits'));
  }

  if ((options.helmetMode ?? 'managed') === 'managed') {
    app.use(securityHeaders({ nonce: true, wasm: true }));
  }

  if (options.browserTelemetry) {
    app.use(options.browserTelemetry.context);
    app.use('/telemetry', options.browserTelemetry.router);
  }

  app.get(['/telemetry/config', '/telemetry/visits/config'], (_request, response) =>
    response.set('cache-control', 'no-store').json({ enabled: false }),
  );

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

  app.get(['/app', '/app/'], (_request, response) => response.redirect(302, '/app/en/'));

  app.get(/^\/app\/(en|es)\/index\.csr\.html$/, async (request, response, next) => {
    if (request.get('sec-fetch-dest') !== 'empty') {
      return next();
    }

    const shell = await readFile(resolve(clientDirectory, request.params[0], 'index.csr.html'), 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      },
    );

    if (shell === undefined) {
      return response.status(404).set('cache-control', 'no-store').json({ error: 'not_found' });
    }

    return response
      .type('html')
      .set('cache-control', 'no-cache')
      .set('content-security-policy', shellPolicy(shell))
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

  documents.use((request, response, next) => {
    if (proxyPolicy && !proxyPolicy.accepts(request)) {
      next(new HttpError(400, 'request_invalid'));

      return;
    }

    engine ??= new AngularNodeAppEngine(proxyPolicy?.engineOptions);

    engine
      .handle(createSsrRequest(request, proxyPolicy?.engineOptions.trustProxyHeaders), {
        auth: options.authContext?.(request) ?? { available: false, session: null },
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

        rendered.headers.delete('etag');
        const nonce = response.locals['cspNonce'] as string | undefined;

        if (nonce && rendered.headers.get('content-type')?.includes('text/html')) {
          // Angular also stamps the build-time nonce into its early hydration bootstrap script.
          const html = await rendered.text();
          const headers = new Headers(rendered.headers);

          headers.delete('content-length');
          rendered = new Response(html.replaceAll('__VISOMI_CSP_NONCE__', nonce), {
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

// Angular's build and development server consume this handler without starting a process runtime.
let defaultApp: Parameters<typeof createNodeRequestHandler>[0] | undefined;

export const reqHandler = createNodeRequestHandler((request, response, next) => {
  defaultApp ??= createApp();

  return defaultApp(request, response, next);
});
