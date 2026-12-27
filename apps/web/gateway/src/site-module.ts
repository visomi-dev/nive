import { fileURLToPath } from 'node:url';

import type { NextFunction, Request, RequestHandler, Response } from 'express';

type SiteHandler = (
  request: Request,
  response: Response,
  next: NextFunction,
  locals?: { authOrigin?: string; siteOrigin?: string; passkeySignInOrigin?: string },
) => ReturnType<RequestHandler>;

export type SiteModule = { handler: SiteHandler; clientDirectory: string };

export function resolveSiteHandler(namespace: unknown): SiteHandler {
  if (
    !namespace ||
    typeof namespace !== 'object' ||
    !('handler' in namespace) ||
    typeof namespace.handler !== 'function'
  ) {
    throw new Error('site_module_invalid');
  }

  return namespace.handler as SiteHandler;
}

export async function loadSite(entry: URL): Promise<SiteModule> {
  if (entry.protocol !== 'file:' || !entry.pathname.endsWith('/server/entry.mjs') || entry.search || entry.hash) {
    throw new Error('site_entry_invalid');
  }

  const namespace: unknown = await import(entry.href);

  return { handler: resolveSiteHandler(namespace), clientDirectory: fileURLToPath(new URL('../client/', entry)) };
}
