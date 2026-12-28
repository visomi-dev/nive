import { expect, test } from './fixtures/http';

test('mounts the API and public site with the host Helmet policy', { tag: '@gateway' }, async ({ request }) => {
  for (const [path, status] of [
    ['/api/', 404],
    ['/api/openapi.json', 404],
    ['/api/missing', 404],
    ['/en/', 200],
    ['/es/', 200],
    ['/api/auth/passkeys', 404],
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
  'rejects foreign hosts and serves the site, the app and the API from one origin',
  { tag: '@gateway' },
  async ({ request, baseURL }) => {
    const former = new URL('/api/auth/session', baseURL);

    former.hostname = 'vault.nive.localhost';

    const [site, api, formerApi, unknown, telemetry, app] = await Promise.all([
      request.get('/en/'),
      request.get('/api/auth/session'),
      request.get(former.href, { headers: { origin: new URL(baseURL!).origin } }),
      request.get('/api/', { headers: { host: 'unrecognized.example.test' } }),
      request.post('/telemetry/errors'),
      request.get('/app/es/missing'),
    ]);

    expect([site, api, formerApi, unknown, telemetry].map((response) => response.status())).toEqual([
      200, 200, 403, 421, 403,
    ]);

    const policy = app.headers()['content-security-policy'];

    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("base-uri 'none'");
    expect(policy).toContain("'wasm-unsafe-eval'");
    expect(policy).not.toMatch(/unsafe-inline|(?<!wasm-)unsafe-eval|accounts\.google\.com/);
  },
);
