import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { RequestHandler } from 'express';
import { expect, it, vi } from 'vitest';

import { createGatewayApp } from './app';
import { webOrigins } from './web-origins';

const production = {
  NODE_ENV: 'production',
  SITE_ORIGIN: 'https://www.example.test:8443',
  AUTH_ORIGIN: 'https://auth.example.test:8443',
  APP_ORIGIN: 'https://app.example.test:8443',
  VAULT_ORIGIN: 'https://vault.example.test:8443',
};

it('accepts explicitly configured sibling production origins and the loopback container origins', () => {
  expect(webOrigins(production, 8080).vault).toBe(production.VAULT_ORIGIN);
  expect(
    webOrigins(
      {
        NODE_ENV: 'production',
        SITE_ORIGIN: 'http://www.nive.localhost:8080',
        AUTH_ORIGIN: 'http://auth.nive.localhost:8080',
        APP_ORIGIN: 'http://app.nive.localhost:8080',
        VAULT_ORIGIN: 'http://vault.nive.localhost:8080',
        APEX_ORIGIN: 'http://nive.localhost:8080',
      },
      8080,
    ).vault,
  ).toBe('http://vault.nive.localhost:8080');
});

it.each([
  { VAULT_ORIGIN: 'https://other.example.test:8443' },
  { VAULT_ORIGIN: production.AUTH_ORIGIN, AUTH_ORIGIN: production.VAULT_ORIGIN },
  { AUTH_ORIGIN: production.APP_ORIGIN, APP_ORIGIN: production.AUTH_ORIGIN },
  { VAULT_ORIGIN: 'https://vault.other.test:8443' },
  { VAULT_ORIGIN: 'https://vault.child.example.test:8443' },
  { VAULT_ORIGIN: 'https://child.vault.example.test:8443' },
  { VAULT_ORIGIN: 'https://vault.example.test:9443' },
  { VAULT_ORIGIN: 'http://vault.example.test:8443' },
  { VAULT_ORIGIN: undefined },
  { AUTH_ORIGIN: undefined },
  { APP_ORIGIN: undefined },
  { SITE_ORIGIN: undefined },
])('rejects an invalid or missing production origin %j', (override) => {
  expect(() => webOrigins({ ...production, ...override }, 8080)).toThrow('gateway_configuration_invalid');
});

const apiResponse: RequestHandler = (_request, response) => {
  response.sendStatus(204);
};

const api = {
  createApp: () => apiResponse,
  authConfig: vi.fn(),
  createAuthentication: vi.fn(),
};

it('routes active Vault operations and returns 404 for retired ceremonies on each host', async () => {
  const origins = webOrigins({}, 3000);
  const server = createGatewayApp({ api, origins }).listen(0, '127.0.0.1');

  await once(server, 'listening');

  const { port } = server.address() as AddressInfo;
  const status = (origin: string, path: string, method: string) =>
    new Promise<number>((resolve, reject) => {
      const host = new URL(origin).host;

      request({ hostname: '127.0.0.1', port, path, method, headers: { host } }, (response) => {
        response.resume();
        resolve(response.statusCode!);
      })
        .on('error', reject)
        .end();
    });

  try {
    for (const origin of [origins.auth, origins.app, origins.vault, origins.site]) {
      const auth = origin === origins.auth ? '/auth' : '/api/auth';

      for (const path of [
        `${auth}/passkeys/registration/options`,
        `${auth}/passkeys/registration/verify`,
        `${auth}/passkeys/authentication/options`,
        `${auth}/passkeys/authentication/verify`,
        '/api/vault/unlock-passkeys/registration/options',
        '/api/vault/unlock-passkeys/registration/verify',
      ]) {
        await expect(status(origin, path, 'POST')).resolves.toBe(404);
      }
    }

    const publicConfirmation = '/auth/google/account/passkey/complete';
    const vaultConfirmation = '/api/auth/google/account/vault/options';

    await expect(status(origins.auth, publicConfirmation, 'POST')).resolves.toBe(204);

    await expect(status(origins.vault, vaultConfirmation, 'POST')).resolves.toBe(204);

    await expect(status(origins.vault, `/api${publicConfirmation}`, 'POST')).resolves.toBe(404);

    await expect(status(origins.auth, vaultConfirmation.slice(4), 'POST')).resolves.toBe(404);

    const unlock = '/api/vault/unlock-passkeys';

    for (const method of ['GET', 'HEAD']) {
      await expect(status(origins.vault, unlock, method)).resolves.toBe(204);
    }

    await expect(status(origins.vault, `${unlock}/authentication/options`, 'POST')).resolves.toBe(204);

    await expect(status(origins.vault, `${unlock}/synthetic`, 'PATCH')).resolves.toBe(204);

    await expect(status(origins.vault, `${unlock}/unknown`, 'GET')).resolves.toBe(404);

    await expect(status(origins.vault, unlock, 'DELETE')).resolves.toBe(404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
