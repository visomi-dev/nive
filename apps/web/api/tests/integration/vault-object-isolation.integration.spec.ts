import { vaultSchema } from '@visomi-stack/backend-db';
import {
  createOperationId,
  exampleWorkspaceTargetSchema,
  syncHeadSchema,
  syncPageSchema,
  syncReadBody,
} from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

import { BackupPayloads } from '../../src/db/backup-payload';

import { base, enableBackupObjects, fixture, resource } from './support/persistence';
import {
  authorize,
  boot,
  deliver,
  identity,
  membershipHead,
  push,
  request,
  transition,
  vaultBase,
} from './support/vault';

let heldRequest: { method: 'get' | 'put'; scopeId: string; pause: () => Promise<void> } | undefined;

async function pauseObject(method: 'get' | 'put', key: string) {
  if (heldRequest?.method !== method || !key.startsWith(`vault-backups/${heldRequest.scopeId}/`)) {
    return;
  }

  const { pause } = heldRequest;

  heldRequest = undefined;

  await pause();
}

enableBackupObjects((objects) => ({
  ...objects,
  async put(key, body) {
    await pauseObject('put', key);

    await objects.put(key, body);
  },
  async get(key, bytes) {
    const body = await objects.get(key, bytes);

    await pauseObject('get', key);

    return body;
  },
}));

function holdObject(method: 'get' | 'put', scopeId: string) {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const resumed = new Promise<void>((resolve) => {
    release = resolve;
  });

  heldRequest = {
    method,
    scopeId,
    pause: () => {
      entered();

      return resumed;
    },
  };

  return {
    entered: started,
    resume() {
      heldRequest = undefined;
      release();
    },
  };
}

async function whileObjectIsHeld<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Request did not complete while object I/O was held')), 5_000);
  });

  try {
    const result = await Promise.race([operation, deadline]);

    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function backedScope(f: Awaited<ReturnType<typeof fixture>>, device = identity()) {
  const created = await f.owner.call(`${base(f.tenant)}/children`, 'POST', { kind: 'resource', objectBackup: true });

  expect(created.status).toBe(200);
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const proof = await boot({ ...f, target }, device);
  const path = `${vaultBase(target)}/sync`;

  return { target, proof, device, path };
}

it('reuses the uploaded object after publication rolls back and commits the receipt once', async () => {
  const f = await fixture();
  const { path, target, device, proof } = await backedScope(f);
  const value = push(device, proof);
  const { backupStaging, opaqueEvents } = vaultSchema;
  const staging = () => resource.db.select().from(backupStaging).where(eq(backupStaging.scopeId, target.scopeId));
  const events = () => resource.db.select().from(opaqueEvents).where(eq(opaqueEvents.scopeId, target.scopeId));
  const rollback = vi.spyOn(BackupPayloads.prototype, 'clear').mockRejectedValueOnce(new Error('synthetic rollback'));

  try {
    await expect(f.owner.call(`${path}/push`, 'POST', value)).resolves.toMatchObject({
      status: 503,
      body: { error: 'persistence_unavailable' },
    });
  } finally {
    rollback.mockRestore();
  }

  await expect(events()).resolves.toEqual([]);

  const [reserved] = await staging();
  const published = await f.owner.call(`${path}/push`, 'POST', value);

  expect(published.status).toBe(200);

  await expect(f.owner.call(`${path}/push`, 'POST', value)).resolves.toMatchObject({
    status: 200,
    body: published.body,
  });

  await expect(events()).resolves.toEqual([
    expect.objectContaining({ envelope: expect.objectContaining({ id: reserved.id }) }),
  ]);

  await expect(staging()).resolves.toEqual([]);
}, 30_000);

function signedPull(
  csrf: string,
  signer: ReturnType<typeof identity>,
  key: Awaited<ReturnType<typeof boot>>['key'],
  epoch = 1,
) {
  const body = { protocol: 1 as const, head: { cursor: 0, checkpoint: null }, limit: 25 };

  return {
    ...body,
    authorization: authorize(signer, key, epoch, 'sync', {
      body: syncReadBody(body, csrf),
      operationId: createOperationId(globalThis.crypto),
    }),
  };
}

it.each(['get', 'put'] as const)(
  'lets a same-tenant sibling pull and push during a stalled object %s',
  async (method) => {
    const f = await fixture();
    const slow = await backedScope(f);
    const sibling = await backedScope(f, identity(slow.device.encryption));
    const siblingWrite = push(sibling.device, sibling.proof);
    const slowWrite = push(slow.device, slow.proof);

    await expect(f.owner.call(`${sibling.path}/push`, 'POST', siblingWrite)).resolves.toMatchObject({ status: 200 });

    if (method === 'get') {
      await expect(f.owner.call(`${slow.path}/push`, 'POST', slowWrite)).resolves.toMatchObject({ status: 200 });
    }

    const held = holdObject(method, slow.target.scopeId);
    const pending =
      method === 'get'
        ? f.owner.call(`${slow.path}/pull`, 'POST', signedPull(f.owner.browserAuth.csrf, slow.device, slow.proof.key))
        : f.owner.call(`${slow.path}/push`, 'POST', slowWrite);

    try {
      await whileObjectIsHeld(held.entered);

      const pulled = await whileObjectIsHeld(
        f.owner.call(
          `${sibling.path}/pull`,
          'POST',
          signedPull(f.owner.browserAuth.csrf, sibling.device, sibling.proof.key),
        ),
      );

      expect(pulled.status).toBe(200);
      expect(syncPageSchema.parse(pulled.body).events[0].envelope).toEqual(siblingWrite.envelope);

      const next = push(sibling.device, sibling.proof, { head: syncPageSchema.parse(pulled.body).head });

      await expect(whileObjectIsHeld(f.owner.call(`${sibling.path}/push`, 'POST', next))).resolves.toMatchObject({
        status: 200,
        body: { cursor: 2 },
      });
    } finally {
      held.resume();

      await pending;
    }

    await expect(pending).resolves.toMatchObject({ status: 200 });
  },
  30_000,
);

it.each(['pull', 'push'] as const)(
  'rejects a device revoked during an in-flight object %s',
  async (action) => {
    const f = await fixture();
    const { target, path, device, proof } = await backedScope(f);
    const peer = identity(device.encryption);
    const enrollment = await request(f.owner, target, peer);
    const devices = `${vaultBase(target)}/devices`;
    const beforeApproval = await membershipHead(f.owner, target);
    const approval = await transition(device, beforeApproval, {
      kind: 'approve',
      memberKind: 'device',
      proof: enrollment,
      delivery: deliver(enrollment),
    });

    await expect(f.owner.call(`${devices}/approve`, 'POST', approval)).resolves.toMatchObject({ status: 200 });

    const original = push(device, proof, { epoch: 2 });
    const published = await f.owner.call(`${path}/push`, 'POST', original);

    expect(published.status).toBe(200);
    const head = syncHeadSchema.parse(published.body);
    const payload =
      action === 'pull'
        ? signedPull(f.owner.browserAuth.csrf, peer, proof.key, 2)
        : push(peer, enrollment, { epoch: 2, head });
    const beforeRevocation = await membershipHead(f.owner, target);
    const revocation = await transition(device, beforeRevocation, {
      kind: 'revoke',
      deviceIds: [peer.id],
    });
    const held = holdObject('get', target.scopeId);
    const pending = f.owner.call(`${path}/${action}`, 'POST', payload);

    try {
      await whileObjectIsHeld(held.entered);

      await expect(whileObjectIsHeld(f.owner.call(`${devices}/revoke`, 'POST', revocation))).resolves.toMatchObject({
        status: 200,
      });
    } finally {
      held.resume();

      await pending;
    }

    const denied = await pending;

    expect(denied.status).toBe(409);
    expect(denied.body).toEqual({ error: 'device_state_conflict' });

    await expect(
      f.owner.call(`${path}/pull`, 'POST', signedPull(f.owner.browserAuth.csrf, device, proof.key, 3)),
    ).resolves.toMatchObject({ status: 200, body: { head, events: [{ envelope: original.envelope }] } });
  },
  30_000,
);

it.each([false, true])(
  'rejects publication from an expired reservation (head changed: %s)',
  async (replace) => {
    const f = await fixture();
    const { path, target, device, proof } = await backedScope(f);
    const interrupted = push(device, proof);
    const held = holdObject('get', target.scopeId);
    const pending = f.owner.call(`${path}/push`, 'POST', interrupted);
    const { backupStaging, opaqueEvents } = vaultSchema;

    try {
      await whileObjectIsHeld(held.entered);

      await whileObjectIsHeld(
        resource.db
          .update(backupStaging)
          .set({ expiresAt: new Date(0) })
          .where(eq(backupStaging.scopeId, target.scopeId)),
      );

      if (replace) {
        await expect(
          whileObjectIsHeld(f.owner.call(`${path}/push`, 'POST', push(device, proof))),
        ).resolves.toMatchObject({
          status: 200,
        });
      }
    } finally {
      held.resume();

      await pending;
    }

    await expect(pending).resolves.toMatchObject(
      replace
        ? { status: 409, body: { error: 'sync_conflict' } }
        : { status: 503, body: { error: 'vault_backup_unavailable' } },
    );

    const events = await resource.db.select().from(opaqueEvents).where(eq(opaqueEvents.scopeId, target.scopeId));

    expect(events).toHaveLength(replace ? 1 : 0);

    if (!replace) {
      await expect(f.owner.call(`${path}/push`, 'POST', interrupted)).resolves.toMatchObject({
        status: 200,
        body: { cursor: 1 },
      });
    }
  },
  30_000,
);
