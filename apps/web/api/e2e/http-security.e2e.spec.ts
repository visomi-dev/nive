import { expect, test } from './fixtures/http';

test(
  'applies the shared Helmet policy to successful requests, 404s and authentication failures',
  { tag: '@api' },
  async ({ request }) => {
    for (const [path, status] of [
      ['/', 200],
      ['/missing', 404],
      ['/vault/unlock-passkeys', 401],
      ['/vault/policy', 401],
      ['/example/cloud/policy', 404],
      ['/persistence/policy', 404],
      ['/example/vault/policy', 404],
      ['/api/vault/policy', 404],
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
    }
  },
);

test(
  'returns controlled 401 and 403 errors without reflecting supplied authentication material',
  { tag: '@api' },
  async ({ request, baseURL }) => {
    const marker = 'SYNTHETIC_PRIVATE_CSRF_9e13';
    const unauthorized = await request.get('/vault/unlock-passkeys');
    const unauthorizedBody = await unauthorized.json();
    const forbidden = await request.post('/auth/passkeys/combined/registration/options', {
      headers: { origin: baseURL!, 'x-csrf-token': marker },
      data: {},
    });
    const forbiddenBody = await forbidden.json();

    expect(unauthorized.status()).toBe(401);
    expect(unauthorizedBody).toEqual({ error: 'authentication_required' });
    expect(forbidden.status()).toBe(403);
    expect(forbiddenBody).toEqual({ error: 'csrf_invalid' });
    expect(forbidden.headers()['x-content-type-options']).toBe('nosniff');
    expect(JSON.stringify({ unauthorizedBody, forbiddenBody })).not.toContain(marker);
  },
);

test(
  'returns 404 and omits retired passkey operations from OpenAPI',
  { tag: ['@api', '@passkeys'] },
  async ({ request }) => {
    const openapi = await request.get('/openapi.json');
    const document = await openapi.json();

    expect(openapi.ok()).toBe(true);
    expect(document.paths['/auth/passkeys/recovery/resume'].post).toBeDefined();
    expect(document.paths['/auth/passkeys/combined/step-up/options'].post).toBeDefined();

    for (const path of [
      '/auth/passkeys/registration/options',
      '/auth/passkeys/registration/verify',
      '/auth/passkeys/authentication/options',
      '/auth/passkeys/authentication/verify',
      '/vault/unlock-passkeys/registration/options',
      '/vault/unlock-passkeys/registration/verify',
    ]) {
      const retired = await request.post(path);

      const body = await retired.json();

      expect(document.paths[path]).toBeUndefined();
      expect(retired.status()).toBe(404);
      expect(body).toEqual({ error: 'not_found' });
    }
  },
);
