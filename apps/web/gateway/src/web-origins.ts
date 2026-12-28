import type { IncomingMessage } from 'node:http';

import type { RequestHandler } from 'express';

export type WebOrigins = { site: string; auth: string; app: string; vault: string; apex?: string };

export function webOrigins(environment: NodeJS.ProcessEnv, port: number): WebOrigins {
  const local = (subdomain: string, protocol: string) => `${protocol}//${subdomain}.nive.localhost:${port}`;
  const required = (key: string, subdomain: string, protocol = 'http:') => {
    const value = environment[key]?.trim();

    if (value) {
      return checkedOrigin(value);
    }

    if (environment['NODE_ENV'] === 'production') {
      throw new Error('gateway_configuration_invalid');
    }

    return checkedOrigin(local(subdomain, protocol));
  };
  const optional = (key: string) => {
    const value = environment[key]?.trim();

    return value ? checkedOrigin(value) : undefined;
  };
  const site = required('SITE_ORIGIN', 'www');
  const auth = required('AUTH_ORIGIN', 'auth', site.protocol);
  const app = required('APP_ORIGIN', 'app', site.protocol);
  const vault = required('VAULT_ORIGIN', 'vault', site.protocol);
  const apex = optional('APEX_ORIGIN');
  const urls = [site, auth, app, vault, apex].filter((url) => url !== undefined);

  if (
    new Set(urls.map((url) => url.hostname)).size !== urls.length ||
    urls.some((url) => url.protocol !== site.protocol)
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
  return /^\/(?:en|es)\/auth\/(?:sign-in(?:\/(?:password|verify|other))?|sign-up(?:\/(?:password|other))?|verify-email|forgot-password|reset-password|google\/(?:verify-email|confirm|link)|recovery(?:\/(?:verify|enroll))?|reauthenticate|device-approval)\/?$/.test(
    path,
  );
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
