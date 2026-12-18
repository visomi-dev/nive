import { expect, test } from './fixtures/http';

test('mounts the API and public site with the host Helmet policy', { tag: '@gateway' }, async ({ request }) => {
  for (const [path, status] of [
    ['/api/', 200],
    ['/api/missing', 404],
    ['/en/', 404],
    ['/app/en/', 200],
    ['/app/es/', 200],
    ['/api/auth/passkeys', 401],
    ['/api/vault/policy', 401],
    ['/api/example/cloud/policy', 404],
    ['/api/persistence/policy', 404],
    ['/api/example/vault/policy', 404],
    ['/api/api/vault/policy', 404],
  ] as const) {
    const response = await request.get(path);
    const headers = response.headers();

    expect(response.status()).toBe(status);
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('no-referrer');
    expect(headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(headers['content-security-policy']).toContain("script-src 'self'");
    expect(headers['content-security-policy']).not.toContain('unsafe-inline');
    expect(headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
    expect(headers['strict-transport-security']).toBeUndefined();
    expect(headers['x-powered-by']).toBeUndefined();
    expect(headers['x-request-id']).toMatch(/^[a-f0-9-]{36}$/);
  }
});

test(
  'rejects foreign hosts and routes public navigation separately from vault API calls',
  { tag: '@gateway' },
  async ({ request, baseURL }) => {
    const main = new URL(baseURL!);

    main.hostname = 'localhost';
    const response = await request.get(new URL('/app/es/personal?example=synthetic', main).href, { maxRedirects: 0 });

    expect(response.status()).toBe(302);
    expect(response.headers()['location']).toBe(new URL('/app/es/personal?example=synthetic', baseURL).href);
    const [site, mainApi, unknown, telemetry, app, migration] = await Promise.all([
      request.get(new URL('/en/', main).href),
      request.get(new URL('/api/auth/session', main).href),
      request.get('/api/', { headers: { host: 'unrecognized.example.test' } }),
      request.post('/telemetry/errors'),
      request.get('/app/es/'),
      request.get(new URL('/vault-migration', main).href),
    ]);

    expect([site.status(), mainApi.status(), unknown.status(), telemetry.status()]).toEqual([200, 404, 421, 404]);

    const policy = app.headers()['content-security-policy'];

    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("base-uri 'none'");
    expect(policy).toContain("'wasm-unsafe-eval'");
    expect(policy).not.toMatch(/unsafe-inline|(?<!wasm-)unsafe-eval|accounts\.google\.com/);

    const framePolicy = migration.headers()['content-security-policy'];

    expect(migration.ok()).toBe(true);
    expect(migration.headers()['x-frame-options']).toBeUndefined();
    expect(framePolicy).toContain(`frame-ancestors ${baseURL}`);
    expect(framePolicy).not.toMatch(/unsafe-inline|unsafe-eval|accounts\.google\.com/);
  },
);
