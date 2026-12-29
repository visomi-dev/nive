import type { APIContext } from 'astro';

export function getSiteOrigin({ locals, site, url }: Pick<APIContext, 'locals' | 'site' | 'url'>): string | URL {
  return 'siteOrigin' in locals && typeof locals.siteOrigin === 'string' ? locals.siteOrigin : (site ?? url.origin);
}
