import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';

import { validProductionVaultOrigins } from '@visomi-stack/web-backend-shared';
import type { RequestHandler, Router } from 'express';

import { handoffEntryButtonStyles, handoffStyles } from './handoff-styles';
import { vaultDocumentReturn, vaultDocument } from './document-paths';

export { vaultDocument } from './document-paths';

export type WebOrigins = { site: string; auth: string; app: string; vault: string; apex?: string };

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
  const urls = [site, auth, app, vault, apex].filter((url) => url !== undefined);

  if (
    new Set(urls.map((url) => url.hostname)).size !== urls.length ||
    auth.protocol !== vault.protocol ||
    app.protocol !== auth.protocol ||
    (environment['NODE_ENV'] === 'production' && !validProductionVaultOrigins(vault, auth, app))
  ) {
    throw new Error('gateway_configuration_invalid');
  }

  return {
    site: site.origin,
    auth: auth.origin,
    app: app.origin,
    vault: vault.origin,
    apex: apex?.origin,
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
  return /^\/(?:en|es)\/auth\/(?:sign-in(?:\/(?:password|verify|other))?|sign-up(?:\/(?:password|other))?|verify-email|forgot-password|reset-password|google\/(?:verify-email|confirm)|recovery(?:\/(?:verify|enroll))?|reauthenticate|google\/link|device-approval)\/?$/.test(
    path,
  );
}

const publicReads = new Set(['/auth/session', '/auth/providers', '/auth/methods']);
const publicWrites = new Set([
  '/auth/change-proof/methods',
  '/auth/change-proof/start',
  '/auth/change-proof/verify',
  '/auth/change-proof/cancel',
  '/auth/logout',
  '/auth/handoff/issue',
  '/auth/handoff/step-up',
  '/auth/handoff/exchange',
  '/auth/reauth/password/start',
  '/auth/reauth/password/complete',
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
  '/auth/google/account/cancel',
  '/auth/google/account/password/start',
  '/auth/google/account/password/verify',
  '/auth/google/account/passkey/start',
  '/auth/google/account/passkey/complete',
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

export function accountDocument(path: string): boolean {
  return /^\/(?:en|es)\/(?:account|security(?:\/(?:passkeys|password|google|totp|recovery-codes|sessions|devices\/review))?|admin\/observability)\/?$/.test(
    path,
  );
}

export function handoffRoutes(
  router: Router,
  origins: WebOrigins,
  surface: 'auth' | 'app' | 'vault',
  { directory }: { directory?: string },
) {
  if (surface !== 'vault') {
    router.get('/handoff/start', (request, response, next) => {
      if (request.query['from'] !== 'vault') {
        return next();
      }

      return document(response, origins.vault, origins.auth, request.query['lang'], combinedHandoffMetadata(surface));
    });
    router.get('/handoff/return', (request, response, next) => {
      if (request.query['from'] !== 'vault') {
        return next();
      }

      return document(response, origins.vault, origins.auth, request.query['lang'], combinedHandoffMetadata(surface));
    });
  }

  if (surface === 'auth') {
    router.get('/handoff/send', (request, response) => {
      const language = request.query['lang'] === 'es' ? 'es' : 'en';
      const target = vaultDocumentReturn(
        typeof request.query['returnTo'] === 'string' ? request.query['returnTo'] : '',
      );
      const to = request.query['to'];

      if (request.query['from'] === 'vault') {
        return redirectHandoff(response, origins.vault, '/handoff/send', { lang: language, from: 'vault', to: 'auth' });
      }

      const path = target.split(/[?#]/, 1)[0];
      const fallback = to === 'vault' && !accountDocument(path);
      const destination = vaultDocument(path) || fallback ? 'vault' : 'app';

      if (to !== 'app' && to !== 'vault') {
        return redirectHandoff(response, origins[destination], '/handoff/start', { lang: language, returnTo: target });
      }

      const metadata = `<meta name="handoff-target" content="${destination}">`;

      return document(response, origins[destination], origins.auth, language, metadata);
    });

    router.get('/handoff/return', (request, response) => {
      const language = request.query['lang'] === 'es' ? 'es' : 'en';
      const destination = request.query['to'] === 'vault' ? 'vault' : 'app';

      return redirectHandoff(response, origins[destination], '/handoff/return', { lang: language });
    });
  } else {
    router.get('/handoff/send', (request, response) => {
      const language = request.query['lang'] === 'es' ? 'es' : 'en';
      const target = vaultDocumentReturn(
        typeof request.query['returnTo'] === 'string' ? request.query['returnTo'] : '',
      );

      if (request.query['from'] === 'vault') {
        if (surface === 'app') {
          return redirectHandoff(response, origins.vault, '/handoff/send', {
            lang: language,
            from: 'vault',
            to: 'app',
          });
        }

        const destination = request.query['to'] === 'auth' ? 'auth' : 'app';

        return document(response, origins[destination], origins.auth, language, combinedHandoffMetadata(destination));
      }

      return redirectHandoff(response, origins.auth, '/handoff/send', {
        lang: language,
        to: surface,
        returnTo: target,
      });
    });

    if (surface === 'vault') {
      router.get('/handoff/return', (request, response, next) => {
        if (request.query['from'] !== 'vault') {
          return next();
        }

        const destination = request.query['to'] === 'auth' ? 'auth' : 'app';
        const lang = request.query['lang'] === 'es' ? 'es' : 'en';

        return redirectHandoff(response, origins[destination], '/handoff/return', { lang, from: 'vault' });
      });
    }

    router.get(['/handoff/start', '/handoff/return'], (request, response) =>
      document(
        response,
        origins.auth,
        origins.auth,
        request.query['lang'],
        `<meta name="handoff-target" content="${surface}">`,
      ),
    );
  }

  router.get('/handoff/entry.css', (_request, response) =>
    response
      .type('css')
      .set('cache-control', 'no-store')
      .send(handoffStyles + handoffEntryButtonStyles),
  );

  if (directory) {
    router.get('/handoff/entry.js', (_request, response) =>
      response.set('cache-control', 'no-store').sendFile(join(directory, 'entry.js')),
    );
  }
}

function combinedHandoffMetadata(destination: 'auth' | 'app'): string {
  return `<meta name="handoff-target" content="${destination}"><meta name="handoff-source" content="vault">`;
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
  auth: string,
  language: unknown,
  content = '',
): void {
  const spanish = language === 'es';
  const heading = spanish ? 'Un momento…' : 'One moment…';
  const nonce = response.locals['cspNonce'] as string;
  const failure = spanish ? 'No pudimos continuar' : "We couldn't continue";
  const signIn = spanish ? 'Entrar' : 'Sign in';

  response
    .type('html')
    .set({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
    .send(
      `<!doctype html><html lang="${spanish ? 'es' : 'en'}"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="peer-origin" content="${peer}"><meta name="auth-origin" content="${auth}">${content}
    <link rel="icon" href="data:,"><link rel="stylesheet" href="/handoff/entry.css">
    <title>${heading} · Nive</title>
    <main><p class="sr-only" role="status">${heading}</p></main>
    <script nonce="${nonce}">
      try {
        const scheme = localStorage.getItem('nive.theme');
        if (scheme === 'light' || scheme === 'dark') {
          document.documentElement.dataset.colorScheme = scheme;
        }
      } catch {
        // Use the system scheme when storage is unavailable.
      }

      {
        const main = document.querySelector('main');
        const failed = (returnTo) => {
          if (main.classList.contains('restart')) {
            return;
          }

          clearTimeout(watchdog);
          const heading = document.createElement('h1');
          const link = document.createElement('a');
          const auth = document.querySelector('meta[name="auth-origin"]').content;
          const locale = document.documentElement.lang;
          const target = new URL('/' + locale + '/auth/sign-in', auth);

          target.searchParams.set('returnTo', returnTo ?? '/' + locale + '/');
          link.href = target.href;
          link.textContent = ${JSON.stringify(signIn)};
          heading.textContent = ${JSON.stringify(failure)};
          heading.tabIndex = -1;
          document.title = heading.textContent + ' · Nive';
          main.classList.add('restart');
          main.replaceChildren(heading, link);
          heading.focus();
        };
        const stalled = () => {
          // The entry can supply a checked return path and stop any request in progress.
          if (window.dispatchEvent(new Event('nive-handoff-stalled', { cancelable: true }))) {
            failed();
          }
        };
        const watchdog = setTimeout(stalled, 8000);

        window.addEventListener('nive-handoff-failed', (event) => failed(event.detail), { once: true });
        window.addEventListener('pagehide', () => clearTimeout(watchdog), { once: true });
        window.addEventListener('pageshow', (event) => {
          if (event.persisted) {
            stalled();
          }
        });
        window.addEventListener('error', (event) => {
          if (event.target instanceof HTMLScriptElement && event.target.getAttribute('src') === '/handoff/entry.js') {
            stalled();
          }
        }, { capture: true });
      }
    </script>
    <script type="module" src="/handoff/entry.js"></script></html>`,
    );
}
