import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  legacyVaultProduct,
  niveVaultProduct,
  syncWatchBody,
  vaultPolicy,
  vaultProductHeader,
  vaultProductProtocol,
  vaultWorkspacePageSchema,
} from '@visomi-stack/shared-db';
import express from 'express';
import { expect, it } from 'vitest';

import { authConfig, createApp, createAuthentication } from '../../src/app';
import { Access } from '../../src/access/service';
import { replacementVaults, requireReplacementBackup } from '../../src/db/passkey-removal';
import { createVaultWatch } from '../../src/db/vault-watch';

import { browserSession, client, resource, syntheticPersistenceSecret } from './support/persistence';
import {
  authorize,
  boot,
  deliver,
  domain,
  identity,
  membershipHead,
  request,
  signedPull,
  transition,
  vaultBase,
} from './support/vault';

it('keeps the authenticated Vault API under exactly one mount prefix and fails closed without backing storage', async () => {
  const host = express();
  const server = createServer(host);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = createAuthentication({
      database: resource.db,
      pool: resource.pool,
      config: authConfig({ origin, secret: syntheticPersistenceSecret }),
    });

    host.use('/api', auth.middleware, createApp({ auth, authMode: 'inherited', basePath: '/api' }));
    host.use(createApp({ auth }));

    const actor = await client();
    const nive = await Access.vault(resource.db).startVault(actor.actor, {}, niveVaultProduct);
    const scope = `/vault/tenants/${nive!.tenantId}/scopes/${nive!.scopeId}/domains/private-resources`;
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
      expect(anonymous.headers.get(vaultProductHeader)).toBe(vaultProductProtocol);
      expect(unverified.headers.get(vaultProductHeader)).toBe(vaultProductProtocol);
      expect(response.headers.get(vaultProductHeader)).toBe(vaultProductProtocol);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(document).toMatchObject({ policy: { product: 'synthetic-example' } });
      expect(document).not.toHaveProperty('objectBackups');

      for (const path of ['/persistence/policy', '/example/vault/policy', '/example/cloud/policy']) {
        const old = await send(`${prefix}${path}`);

        expect(old.status).toBe(404);
        expect(old.headers.get(vaultProductHeader)).toBeNull();
      }

      const legacyTenant = await send(`${prefix}/vault/tenants`, {});
      const id = actor.actor.principal.id;
      const legacyRecords = await send(`${prefix}/vault/tenants/${id}/scopes/${id}/domains/operations/records`);

      expect(legacyTenant.status).toBe(404);
      expect(legacyRecords.status).toBe(404);
      expect(legacyRecords.headers.get(vaultProductHeader)).toBe(vaultProductProtocol);

      const validation = await send(`${prefix}/vault/workspaces/not-a-tenant/not-a-scope/product`);
      const oldClient = await send(`${prefix}${scope}/devices`);

      expect(validation.status).toBe(400);
      expect(validation.headers.get(vaultProductHeader)).toBe(vaultProductProtocol);
      expect(oldClient.status).toBe(425);
      expect(oldClient.headers.get(vaultProductHeader)).toBe(vaultProductProtocol);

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
    expect(doublePrefix.headers.get(vaultProductHeader)).toBeNull();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('sets the product server-side and fences an old browser before it can request a device', async () => {
  const account = await client();
  const access = Access.vault(resource.db);
  const legacy = await access.startVault(account.actor, {});
  const target = await access.startVault(account.actor, {}, niveVaultProduct);

  expect(legacy?.product).toBe(legacyVaultProduct);
  expect(target?.product).toBe(niveVaultProduct);
  expect(target?.scopeId).not.toBe(legacy?.scopeId);

  const protocol = { [vaultProductHeader]: vaultProductProtocol };
  const productPath = `/vault/workspaces/${target!.tenantId}/${target!.scopeId}/product`;
  const devicePath = `/vault/tenants/${target!.tenantId}/scopes/${target!.scopeId}/domains/private-resources/devices`;

  await expect(account.call(productPath, 'GET', undefined, protocol)).resolves.toMatchObject({
    status: 200,
    body: { product: niveVaultProduct },
  });

  await expect(account.call(devicePath)).resolves.toMatchObject({
    status: 425,
    body: { error: 'unsupported-version' },
  });

  const outsider = await client();

  await expect(outsider.call(productPath, 'GET', undefined, protocol)).resolves.toMatchObject({ status: 403 });
});

it('keeps both Personal and Household products separate for a single account', async () => {
  const browser = await client();
  const protocol = { [vaultProductHeader]: vaultProductProtocol };
  const owner = {
    ...browser,
    call: (path: string, method?: string, body?: unknown) => browser.call(path, method, body, protocol),
  };
  const access = Access.vault(resource.db);
  const primary = identity();
  const make = async (kind: 'personal' | 'family', product: typeof legacyVaultProduct | typeof niveVaultProduct) => {
    const target = await access.startVault(owner.actor, { kind }, product);

    expect(target).toBeTruthy();

    const proof = await boot({ owner, target: target! }, primary);

    expect(proof.key.product).toBe(product);

    return { target: target!, proof };
  };
  const legacyPersonal = await make('personal', legacyVaultProduct);
  const nivePersonal = await make('personal', niveVaultProduct);
  const legacyHousehold = await make('family', legacyVaultProduct);
  const niveHousehold = await make('family', niveVaultProduct);

  const capable = await owner.call('/vault/workspaces');
  const legacy = await browser.call('/vault/workspaces');

  expect(capable.status).toBe(200);
  expect(vaultWorkspacePageSchema.parse(capable.body).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...legacyPersonal.target, kind: 'personal' }),
      expect.objectContaining({ ...nivePersonal.target, kind: 'personal' }),
      expect.objectContaining({ ...legacyHousehold.target, kind: 'family' }),
      expect.objectContaining({ ...niveHousehold.target, kind: 'family' }),
    ]),
  );
  expect(legacy.status).toBe(200);
  expect(legacy.body.items.map(({ scopeId }) => scopeId).sort()).toEqual(
    [legacyPersonal.target.scopeId, legacyHousehold.target.scopeId].sort(),
  );
  expect(legacy.body.items.every((item) => !Object.hasOwn(item, 'product'))).toBe(true);

  const device = identity(primary.encryption);

  await expect(
    browser.call(`${vaultBase(nivePersonal.target)}/devices/request`, 'POST', {
      deviceId: device.id,
      keys: device.keys,
    }),
  ).resolves.toMatchObject({ status: 425 });

  const pairing = await request(owner, nivePersonal.target, device);

  await expect(owner.call(`${vaultBase(nivePersonal.target)}/devices/pairing`, 'POST', pairing)).resolves.toMatchObject(
    {
      status: 200,
    },
  );

  await expect(owner.call('/vault/pairing-requests')).resolves.toMatchObject({
    status: 200,
    body: [expect.objectContaining({ ...nivePersonal.target, requestId: pairing.requestId })],
  });

  await expect(browser.call('/vault/pairing-requests')).resolves.toMatchObject({ status: 200, body: [] });

  const verifyPins = (pins: Parameters<typeof requireReplacementBackup>[3]) =>
    resource.db.transaction((tx) => requireReplacementBackup(resource.db, tx, owner.actor.principal.id, pins, true));
  const targets = [legacyPersonal, nivePersonal, legacyHousehold, niveHousehold];
  const pins = targets.map(({ target: { product, ...target } }) => ({
    ...target,
    generation: 1,
    ...(product === niveVaultProduct ? { product } : {}),
  }));

  await expect(
    resource.db.transaction((tx) => replacementVaults(resource.db, tx, owner.actor.principal.id, false, true)),
  ).resolves.toEqual(expect.arrayContaining(targets.map(({ target }) => expect.objectContaining(target))));

  await expect(verifyPins(pins)).resolves.toBeUndefined();

  await expect(verifyPins(pins.map(({ product: _product, ...pin }) => pin))).rejects.toMatchObject({
    code: 'vault_backup_required',
  });

  const watch = createVaultWatch(resource.db);
  const session = { id: owner.actor.sessionId, user: owner.actor.principal, csrf: owner.browserAuth.csrf };
  const watchBody = syncWatchBody(session.csrf);

  for (const { target, proof } of targets) {
    const otherProduct = proof.key.product === legacyVaultProduct ? niveVaultProduct : legacyVaultProduct;
    const wrong = { ...proof.key, product: otherProduct };
    const current = authorize(primary, proof.key, 1, 'sync', { body: watchBody });
    const crossed = authorize(primary, wrong, 1, 'sync', { body: watchBody });

    await expect(watch(session, current, vaultProductProtocol)).resolves.toMatchObject({
      scopeId: target.scopeId,
      domain,
    });

    await expect(watch(session, crossed, vaultProductProtocol)).rejects.toMatchObject({ status: 425 });

    await expect(
      owner.call(`${vaultBase(target)}/sync/pull`, 'POST', signedPull(owner.browserAuth.csrf, primary, wrong)),
    ).resolves.toMatchObject({ status: 425 });
  }

  const head = await membershipHead(owner, nivePersonal.target);
  const approval = await transition(primary, head, {
    kind: 'approve',
    memberKind: 'device',
    proof: pairing,
    delivery: deliver(pairing),
  });

  await expect(
    owner.call(`${vaultBase(legacyPersonal.target)}/devices/approve`, 'POST', approval),
  ).resolves.toMatchObject({ status: 400, body: { error: 'device_challenge_invalid' } });

  await expect(
    owner.call(`${vaultBase(nivePersonal.target)}/devices/approve`, 'POST', approval),
  ).resolves.toMatchObject({ status: 200 });
});

it('rejects legacy setup when the account already has a Nive vault', async () => {
  const owner = await client();
  const actor = { ...owner.actor, productAware: false };
  const access = Access.vault(resource.db);
  const target = await access.startVault(owner.actor, {}, niveVaultProduct);

  await expect(access.startVault(actor, {})).rejects.toMatchObject({ status: 425 });

  const protocol = { [vaultProductHeader]: vaultProductProtocol };
  const capable = {
    ...owner,
    call: (path: string, method?: string, body?: unknown) => owner.call(path, method, body, protocol),
  };

  await boot({ owner: capable, target: target! }, identity());

  await expect(access.startVault(actor, {})).rejects.toMatchObject({ status: 425 });

  await expect(
    access.startVault({ ...actor, principal: { ...actor.principal, method: 'local-agent' } }, {}),
  ).rejects.toMatchObject({
    status: 425,
    code: 'sync_protocol_unsupported',
  });
});

it('does not authorize creation for a product outside an explicit policy', async () => {
  const owner = await client();
  const actor = { ...owner.actor, productAware: false };
  const isolatedPolicy = new Access(resource.db, vaultPolicy(legacyVaultProduct));

  await expect(isolatedPolicy.startVault({ ...actor, productAware: true }, {}, niveVaultProduct)).rejects.toMatchObject(
    { status: 403 },
  );

  await expect(isolatedPolicy.startVault(actor, {})).resolves.toMatchObject({ product: legacyVaultProduct });
});
