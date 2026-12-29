import type { APIRoute } from 'astro';

import { getSiteOrigin } from '../site-origin';

export const GET: APIRoute = (context) => {
  const sitemap = new URL('/sitemap.xml', getSiteOrigin(context));

  return new Response(`User-agent: *\nDisallow: /app\nSitemap: ${sitemap.href}\n`, {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
};
