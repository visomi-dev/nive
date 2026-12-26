import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';

import type { RequestHandler, Response } from 'express';
import helmet from 'helmet';

const nonceSource = (_request: unknown, response: ServerResponse) =>
  `'nonce-${(response as Response).locals['cspNonce']}'`;

export function securityHeaders(
  options: {
    production?: boolean;
    nonce?: boolean;
    google?: boolean;
    wasm?: boolean;
    vault?: { migrationOrigin?: string; embeddedBy?: string };
  } = {},
): RequestHandler {
  const production = options.production ?? process.env['NODE_ENV'] === 'production';
  const sources = ["'self'", ...(options.nonce ? [nonceSource] : [])];
  const vault = options.vault;
  const embeddingHeaders = vault?.embeddedBy
    ? { xFrameOptions: false as const, crossOriginResourcePolicy: false as const }
    : {};
  const headers = helmet({
    contentSecurityPolicy: {
      useDefaults: !vault,
      directives: {
        ...isolatedDirectives(vault),
        styleSrc: [...sources, ...(options.google ? ['https://accounts.google.com/gsi/style'] : [])],
        scriptSrc: [
          ...sources,
          ...(options.wasm ? ["'wasm-unsafe-eval'"] : []),
          ...(options.google ? ['https://accounts.google.com/gsi/client'] : []),
        ],
        ...(options.google
          ? {
              connectSrc: ["'self'", 'https://accounts.google.com/gsi/'],
              frameSrc: ["'self'", 'https://accounts.google.com/gsi/'],
            }
          : {}),
        upgradeInsecureRequests: production ? [] : null,
      },
    },
    // HTTPS policy must not pin local HTTP development or unrelated subdomains.
    strictTransportSecurity: production ? { maxAge: 31536000, includeSubDomains: false } : false,
    ...embeddingHeaders,
    ...(options.google
      ? {
          crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' as const },
          // GIS checks the embedding origin; never disclose a document's path or query.
          referrerPolicy: { policy: 'strict-origin' as const },
        }
      : {}),
  });

  return (request, response, next) => {
    if (options.nonce) {
      response.locals['cspNonce'] = randomBytes(32).toString('base64');
    }

    headers(request, response, next);
  };
}

function isolatedDirectives(vault?: { migrationOrigin?: string; embeddedBy?: string }): Record<string, string[]> {
  if (!vault) {
    return {};
  }

  return {
    defaultSrc: ["'none'"],
    baseUri: ["'none'"],
    connectSrc: ["'self'"],
    fontSrc: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: [vault.embeddedBy ?? "'none'"],
    frameSrc: [vault.migrationOrigin ?? "'none'"],
    imgSrc: ["'self'", 'data:', 'blob:'],
    manifestSrc: ["'self'"],
    objectSrc: ["'none'"],
    workerSrc: ["'self'"],
  };
}
