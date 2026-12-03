import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';
import { expect, it } from 'vitest';

import { authConfig, createApp, createAuthentication } from '../../src/app';

import { browserSession, client, resource, syntheticPersistenceSecret } from './support/persistence';

it('keeps the authenticated Vault API under exactly one mount prefix and fails closed without backing storage', async () => {
  const host = express();
  const server = createServer(host);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = createAuthentication({
      database: resource.db,
      pool: resource.pool,
      config: authConfig({ origin, rpId: '127.0.0.1', secret: syntheticPersistenceSecret }),
    });

    host.use('/api', auth.middleware, createApp({ auth, authMode: 'inherited', basePath: '/api' }));
    host.use(createApp({ auth }));

    const actor = await client();
    const limited = await browserSession({ ...actor.actor.principal, level: 'unverified' });
    const headers = {
      cookie: `visomi.sid=${actor.browserAuth.cookie}`,
      origin,
      'x-csrf-token': actor.browserAuth.csrf,
      'content-type': 'application/json',
    };
    const send = (path: string, body?: unknown) =>
      fetch(`${origin}${path}`, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });

    for (const prefix of ['', '/api']) {
      const policyPath = `${prefix}/vault/policy`;
      const anonymous = await fetch(`${origin}${policyPath}`);
      const unverified = await fetch(`${origin}${policyPath}`, { headers: { cookie: `visomi.sid=${limited.cookie}` } });
      const response = await send(policyPath);
      const document = await response.json();

      expect(anonymous.status).toBe(401);
      expect(unverified.status).toBe(403);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(document).toMatchObject({ policy: { product: 'synthetic-example' } });
      expect(document).not.toHaveProperty('objectBackups');

      for (const path of ['/persistence/policy', '/example/vault/policy', '/example/cloud/policy']) {
        const old = await send(`${prefix}${path}`);

        expect(old.status).toBe(404);
      }

      const legacyTenant = await send(`${prefix}/vault/tenants`, {});
      const id = actor.actor.principal.id;
      const legacyRecords = await send(`${prefix}/vault/tenants/${id}/scopes/${id}/domains/operations/records`);

      expect(legacyTenant.status).toBe(404);
      expect(legacyRecords.status).toBe(404);

      const setup = await send(`${prefix}/vault/workspaces/setup`, {});

      expect(setup.status).toBe(503);

      await expect(setup.json()).resolves.toEqual({ error: 'vault_backup_unavailable' });

      const specs = await send(`${prefix}/openapi.json`);
      const specBody = await specs.json();
      const spec = specBody as { servers: { url: string }[]; paths: Record<string, unknown> };

      expect(spec.servers).toEqual([{ url: prefix || '/' }]);
      expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(['/vault/policy', '/vault/workspaces/setup']));
      expect(
        Object.keys(spec.paths).some(
          (path) => path.startsWith('/persistence') || path.startsWith('/api') || path.startsWith('/example'),
        ),
      ).toBe(false);
      expect(Object.keys(spec.paths).some((path) => path.startsWith('/vault/') && path.endsWith('/records'))).toBe(
        false,
      );
    }

    const doublePrefix = await send('/api/api/vault/policy');

    expect(doublePrefix.status).toBe(404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
