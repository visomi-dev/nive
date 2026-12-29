import { expect, test } from '@playwright/test';

test(
  'the sitemap lists exactly the canonical public pages and their language alternates',
  { tag: '@site-pages' },
  async ({ page, request, baseURL }) => {
    const response = await request.get('/sitemap.xml', { maxRedirects: 0 });

    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toBe('application/xml; charset=utf-8');

    const xml = await response.text();
    const { root, entries } = await page.evaluate((source) => {
      const sitemapNamespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';
      const xhtmlNamespace = 'http://www.w3.org/1999/xhtml';
      const document = new DOMParser().parseFromString(source, 'application/xml');
      const urlset = document.documentElement;

      return {
        root: [urlset.localName, urlset.namespaceURI],
        entries: Array.from(urlset.getElementsByTagNameNS(sitemapNamespace, 'url'), (entry) => ({
          loc: entry.getElementsByTagNameNS(sitemapNamespace, 'loc')[0]?.textContent,
          alternates: Array.from(entry.getElementsByTagNameNS(xhtmlNamespace, 'link'), (link) => ({
            rel: link.getAttribute('rel'),
            hreflang: link.getAttribute('hreflang'),
            href: link.getAttribute('href'),
          })),
        })),
      };
    }, xml);

    const suffixes = ['', 'help/', 'docs/', 'architecture/', 'ui/', 'foundations/', 'privacy/'];
    const languagePairs = suffixes.map((suffix) =>
      ['en', 'es'].map((hreflang) => ({
        rel: 'alternate',
        hreflang,
        href: new URL(`/${hreflang}/${suffix}`, baseURL).href,
      })),
    );

    expect(root).toEqual(['urlset', 'http://www.sitemaps.org/schemas/sitemap/0.9']);
    expect(entries.map(({ loc }) => loc).sort()).toEqual(
      languagePairs
        .flat()
        .map(({ href }) => href)
        .sort(),
    );

    for (const pair of languagePairs) {
      for (const { href } of pair) {
        await test.step(href, async () => {
          const entry = entries.find(({ loc }) => loc === href);
          const document = await request.get(href, { maxRedirects: 0 });

          expect(entry?.alternates).toHaveLength(2);
          expect(entry?.alternates).toEqual(expect.arrayContaining(pair));
          expect(document.status()).toBe(200);
          expect(document.headers()['x-robots-tag'] ?? '').not.toMatch(/\bnoindex\b/i);

          const html = await document.text();
          const { canonicals, alternates, robots } = await page.evaluate((source) => {
            const { head } = new DOMParser().parseFromString(source, 'text/html');

            return {
              canonicals: Array.from(head.querySelectorAll('link[rel="canonical"]'), (link) =>
                link.getAttribute('href'),
              ),
              alternates: Array.from(head.querySelectorAll('link[rel="alternate"][hreflang]'), (link) => ({
                rel: link.getAttribute('rel'),
                hreflang: link.getAttribute('hreflang'),
                href: link.getAttribute('href'),
              })),
              robots: Array.from(head.querySelectorAll('meta[name="robots" i]'), (meta) =>
                meta.getAttribute('content'),
              ),
            };
          }, html);

          expect(canonicals).toEqual([href]);
          expect(alternates).toHaveLength(2);
          expect(alternates).toEqual(expect.arrayContaining(pair));
          expect(robots.join(' ')).not.toMatch(/\bnoindex\b/i);
        });
      }
    }
  },
);

test(
  'robots.txt disallows app crawling and announces the sitemap',
  { tag: '@site-pages' },
  async ({ request, baseURL }) => {
    const response = await request.get('/robots.txt', { maxRedirects: 0 });

    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toMatch(/^text\/plain\b/);

    const text = await response.text();

    expect(text.trimEnd().split(/\r?\n/)).toEqual([
      'User-agent: *',
      'Disallow: /app',
      `Sitemap: ${new URL('/sitemap.xml', baseURL).href}`,
    ]);
  },
);

test(
  'the button and shell demos omit canonical and language alternate links',
  { tag: '@site-pages' },
  async ({ page }) => {
    for (const locale of ['en', 'es']) {
      for (const path of ['button/', 'ui/shell/']) {
        const response = await page.goto(`/${locale}/${path}`);

        expect(response?.status()).toBe(200);

        await expect(page.locator('head link[rel="canonical"], head link[rel="alternate"][hreflang]')).toHaveCount(0);
      }
    }
  },
);
