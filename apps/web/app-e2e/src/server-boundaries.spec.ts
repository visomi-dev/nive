import { expect, test } from './support/fixtures';

const area = { tag: ['@gateway', '@shell'] };

test(
  'does not expose raw Angular HTML templates, including encoded paths and HEAD requests',
  area,
  async ({ request }) => {
    for (const locale of ['en', 'es']) {
      for (const filename of ['index.csr.html', 'index.csr%2Ehtml', '%69ndex.csr.html']) {
        const path = `/app/${locale}/${filename}`;
        const document = await request.get(path);
        const html = await document.text();
        const head = await request.head(path);

        expect(document.status()).toBe(404);
        expect(head.status()).toBe(404);
        expect(html).not.toContain('__VISOMI_CSP_NONCE__');
      }
    }
  },
);

test('renders sign-in through Angular with a fresh nonce and working hydration', area, async ({ page, request }) => {
  const failures: string[] = [];

  page.on('pageerror', (error) => failures.push(error.name));
  page.on('console', (message) => {
    if (message.type() === 'error') {
      failures.push(message.text());
    }
  });

  for (const locale of ['en', 'es']) {
    const path = `/app/${locale}/auth/sign-in/password`;
    const response = await request.get(path);
    const html = await response.text();
    const nonce = html.match(/ngcspnonce="([^"]+)"/i)?.[1];

    expect(response.status()).toBe(200);
    expect(nonce).toBeTruthy();
    expect(nonce).not.toBe('__VISOMI_CSP_NONCE__');
    expect(response.headers()['content-security-policy']).toContain(`'nonce-${nonce}'`);
    expect(response.headers()['cache-control']).toBe('no-store, no-transform');
    expect(html).not.toContain('__VISOMI_CSP_NONCE__');
    expect(html).toContain('data-button-progress');
    expect(html).not.toContain('url("/media/');

    const stylesheet = html.match(/href="([^"]*styles-[^"]+\.css)"/)?.[1];

    expect(stylesheet).toBeTruthy();

    const css = await request.get(stylesheet!.startsWith('/') ? stylesheet! : `/app/${locale}/${stylesheet}`);
    const styles = await css.text();

    expect(css.ok()).toBe(true);
    expect(styles).toMatch(/url\(["']?(?:\.\/)?media\/nive-loader-smil-[^"')]+\.svg["']?\)/);

    for (const mode of ['navigate', 'same-origin']) {
      const forwarded = await request.get(path, {
        headers: { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': mode, accept: 'text/html' },
      });

      expect(forwarded.status()).toBe(200);
      expect(forwarded.headers()['cache-control']).toBe('no-store, no-transform');
      expect(forwarded.headers()['content-security-policy']).not.toContain(`'nonce-${nonce}'`);
    }

    const subresource = await request.get(path, {
      headers: { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'same-origin', accept: 'application/json' },
    });
    const subresourceBody = await subresource.text();

    expect(subresource.status()).toBe(404);
    expect(subresourceBody).not.toContain('ngcspnonce');

    const navigation = await page.goto(path);
    const navigatedHtml = await navigation?.text();
    const navigationNonce = navigatedHtml?.match(/ngcspnonce="([^"]+)"/i)?.[1];

    expect(navigation?.status()).toBe(200);
    expect(navigation?.headers()['cache-control']).toBe('no-store, no-transform');
    expect(navigationNonce).toBeTruthy();
    expect(navigationNonce).not.toBe(nonce);
    expect(navigation?.headers()['content-security-policy']).toContain(`'nonce-${navigationNonce}'`);

    await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

    await expect(page.locator('body')).toHaveCSS('font-family', /Manrope/);

    expect(failures).toEqual([]);
  }
});

test(
  'installs the app as a standalone web app while the public site opens in the browser',
  area,
  async ({ request }) => {
    for (const locale of ['en', 'es']) {
      const response = await request.get(`/app/${locale}/brand/site.webmanifest`);

      expect(response.ok()).toBe(true);
      const manifest = await response.json();

      expect(manifest).toMatchObject({ display: 'standalone', scope: '../', start_url: '../' });
    }

    const site = await request.get('/site.webmanifest');

    expect(site.ok()).toBe(true);
    const siteManifest = await site.json();

    expect(siteManifest).toMatchObject({ display: 'browser' });
  },
);

test('serves locale-scoped worker files and the CSR shell with its own CSP', area, async ({ request }) => {
  for (const locale of ['en', 'es']) {
    const root = `${String(test.info().project.metadata['vaultOrigin'])}/app/${locale}/`;
    const scope = `/app/${locale}/`;
    const manifest = await request.get(`${root}ngsw.json`);
    const worker = await request.get(`${root}ngsw-worker.js`);
    const entry = await request.get(`${root}app-shell-worker.js`);
    const shell = await request.get(`${root}index.csr.html`, { headers: { 'sec-fetch-dest': 'empty' } });

    for (const asset of [manifest, worker, entry, shell]) {
      expect(asset.ok()).toBe(true);
      expect(asset.headers()['cache-control']).toBe('no-cache');
      expect(asset.headers()['set-cookie']).toBeUndefined();
    }

    expect(manifest.headers()['content-type']).toContain('application/json');
    expect(worker.headers()['content-type']).toMatch(/javascript/);
    expect(entry.headers()['content-type']).toMatch(/javascript/);
    expect(shell.headers()['content-type']).toContain('text/html');
    const policy = shell.headers()['content-security-policy'];

    expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval'");

    expect(policy).toContain("style-src 'self' 'nonce-");
    expect(policy).toContain("base-uri 'none'");
    expect(policy).not.toContain("'unsafe-inline'");

    const config = await manifest.json();
    const html = await shell.text();

    expect(config.index).toBe(`${scope}index.csr.html`);
    expect(config.navigationRequestStrategy).toBe('freshness');
    expect(config.dataGroups).toEqual([]);
    const cachedAssets = Object.keys(config.hashTable);

    expect(cachedAssets.every((path) => path.startsWith(scope))).toBe(true);
    expect(cachedAssets).not.toContain(`${scope}app-shell-worker.js`);

    expect(html).not.toContain('<base ');
    expect(html).toContain(`src="${scope}main-`);
    expect(html).toMatch(/<body[^>]*\bngcm/);
    expect(html).not.toContain('auth-initial-session');
  }
});

test(
  'returns a fixed 400 for malformed path encoding without reflecting private material',
  area,
  async ({ request }) => {
    for (const path of ['/app/en/%zz', '/app/es/%', '/api/%C3%28']) {
      const response = await request.get(`${path}?private=SYNTHETIC_PRIVATE_QUERY`);
      const body = await response.json();

      expect(response.status()).toBe(400);
      expect(body).toEqual({ error: 'request_invalid' });
    }

    const vault = String(test.info().project.metadata['vaultOrigin']);
    const validPercent = await request.get(`${vault}/app/en/%25`);
    const markup = await validPercent.text();

    expect(validPercent.status()).toBe(404);
    expect(markup).toContain('Page not found</h1>');
  },
);
