import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { RequestHandler } from 'express';
import { expect, it, vi } from 'vitest';

import { createGatewayApp } from './app';
import { webOrigins } from './web-origins';

it('requires the exact production Vault origin', () => {
  const environment = {
    NODE_ENV: 'production',
    SITE_ORIGIN: 'https://www.gonive.com',
    AUTH_ORIGIN: 'https://auth.gonive.com',
    APP_ORIGIN: 'https://app.gonive.com',
    VAULT_ORIGIN: 'https://vault.gonive.com',
  };

  expect(webOrigins(environment, 8080).vault).toBe(environment.VAULT_ORIGIN);
  expect(() => webOrigins({ ...environment, VAULT_ORIGIN: 'https://other.gonive.com' }, 8080)).toThrow(
    'gateway_configuration_invalid',
  );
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
