import type { APIRoute } from 'astro';

import { siteLocales, sitePath, type SitePage } from '../content/site';
import { getSiteOrigin } from '../site-origin';

// Terms remain a draft with unfilled placeholders pending VIS-207.
const indexablePages: readonly SitePage[] = ['home', 'help', 'docs', 'architecture', 'ui', 'foundations', 'privacy'];
const xmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

export const GET: APIRoute = (context) => {
  const origin = getSiteOrigin(context);
  const entries = indexablePages.flatMap((page) => {
    const urls = siteLocales.map((locale) => ({
      locale,
      href: new URL(sitePath(locale, page), origin).href.replaceAll(/[&<>"']/g, (character) => xmlEntities[character]),
    }));
    const alternates = urls
      .map(({ locale, href }) => `    <xhtml:link rel="alternate" hreflang="${locale}" href="${href}" />`)
      .join('\n');

    return urls.map(({ href }) => `  <url>\n    <loc>${href}</loc>\n${alternates}\n  </url>`);
  });

  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n` +
      `${entries.join('\n')}\n</urlset>\n`,
    { headers: { 'content-type': 'application/xml; charset=utf-8' } },
  );
};
