import { authSchema } from '@visomi-stack/backend-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { browserSession, client, enableBackupObjects, resource } from './support/persistence';
import { bootstrapBody, identity, request, vaultBase } from './support/vault';

enableBackupObjects((objects) => objects);

it('marks only expressly deferred primary-only browser bootstraps and protects the status', async () => {
  const owner = await client();
  const outsider = await client();
  const unverified = await client(false);
  const setup = await owner.call('/vault/workspaces/setup', 'POST', { kind: 'personal' });
  const target = setup.body as Parameters<typeof vaultBase>[0];
  const url = `${vaultBase(target)}/recovery-deferral`;

  await expect(outsider.call(url)).resolves.toMatchObject({ status: 403 });

  await expect(unverified.call(url)).resolves.toMatchObject({ status: 403 });

  const household = await owner.call('/vault/workspaces/setup', 'POST', { kind: 'family' });
  const householdTarget = household.body as Parameters<typeof vaultBase>[0];

  await expect(owner.call(`${vaultBase(householdTarget)}/recovery-deferral`)).resolves.toMatchObject({ status: 403 });

  const runtime = await browserSession({ ...owner.actor.principal, method: 'local-agent' });
  const runtimeHeaders = { cookie: `visomi.sid=${runtime.cookie}`, 'x-csrf-token': runtime.csrf };

  await expect(owner.call(url, 'GET', undefined, runtimeHeaders)).resolves.toMatchObject({ status: 403 });

  await expect(owner.call(url)).resolves.toMatchObject({ status: 200, body: { approvedAt: null, eligible: true } });

  const device = identity();
  const bodyProof = await request(owner, target, device);
  const body = await bootstrapBody(device, bodyProof);

  await expect(outsider.call(url, 'POST', body)).resolves.toMatchObject({ status: 403 });

  await expect(owner.call(url, 'POST', body, runtimeHeaders)).resolves.toMatchObject({ status: 403 });

  await expect(owner.call(url, 'POST', body)).resolves.toMatchObject({ status: 200, body: { epoch: 1 } });

  await expect(owner.call(url)).resolves.toMatchObject({
    status: 200,
    cache: 'private, no-store',
    body: { approvedAt: expect.any(String), eligible: true, serverTime: expect.any(String) },
  });
});

it('preserves primary-only bootstraps for accounts outside the deferral cohort', async () => {
  const owner = await client();
  const setup = await owner.call('/vault/workspaces/setup', 'POST', { kind: 'personal' });
  const target = setup.body as Parameters<typeof vaultBase>[0];
  const path = vaultBase(target);

  await resource.db
    .update(authSchema.users)
    .set({ deferredRecoveryEligible: false })
    .where(eq(authSchema.users.id, owner.actor.principal.id));

  const device = identity();
  const rejectedProof = await request(owner, target, device);
  const rejected = await bootstrapBody(device, rejectedProof);

  await expect(owner.call(`${path}/recovery-deferral`, 'POST', rejected)).resolves.toMatchObject({ status: 403 });

  const primaryProof = await request(owner, target, device);
  const primary = await bootstrapBody(device, primaryProof);

  await expect(owner.call(`${path}/devices/bootstrap`, 'POST', primary)).resolves.toMatchObject({ status: 200 });

  await expect(owner.call(`${path}/recovery-deferral`)).resolves.toMatchObject({
    status: 200,
    body: { approvedAt: null, eligible: false },
  });
});
