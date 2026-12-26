import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHouseholdLedger, householdLedgerObjectId, type HouseholdLedger } from '@nive/household';
import {
  syncCheckpointMessage,
  syncReadSchema,
  syncPushRequestSchema,
  syncWriteMembers,
  vaultLocalKey,
  type MembershipHead,
  type SyncEvent,
} from '@visomi-stack/shared-db';
import { replicaId, type PendingWrite } from '@visomi-stack/web-frontend-db';
import { expect, it } from 'vitest';

import { RuntimeCustody, newBinding } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { FileVaultStorage } from './vault-storage';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const target = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
const expense = { amountMinor: '850', payerId: owner.id, description: 'Synthetic expense' };
const signal = new AbortController().signal;

it('resumes staged Household creation through each interrupted push and verifies a lost index receipt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-household-block-outbox-'));
  const head: MembershipHead = {
    ownerId: owner.id,
    key: { ...vaultLocalKey(target), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const events: SyncEvent[] = [];
  const attempts: PendingWrite[] = [];
  let fail: 'before' | 'after' | undefined;
  const latest = () => ({ cursor: events.length, checkpoint: events.at(-1)?.checkpoint ?? null });
  const api = {
    ownerId: owner.id,
    origin: 'http://localhost:8080',
    csrf: 'synthetic-csrf',
    async request(path: string, _signal: AbortSignal, body: unknown) {
      if (path.endsWith('/sync/pull')) {
        const { head: previous } = syncReadSchema.parse(body);

        return {
          protocol: 2,
          generation: 1,
          epoch: 1,
          phase: 'ready',
          writerAccepted: events.length,
          more: false,
          head: latest(),
          events: events.slice(previous.cursor),
        };
      }

      const { protocols: _protocols, ...write } = syncPushRequestSchema.parse(body);

      if (!('writes' in write) || !write.householdBlocks || !write.authorization) {
        throw new Error('Expected a signed Household batch');
      }

      attempts.push({ ...write, authorization: write.authorization });
      const failure = fail;

      fail = undefined;

      if (failure === 'before') {
        throw new Error('synthetic interruption');
      }

      expect(write.head).toEqual(latest());

      for (const { envelope } of write.writes) {
        const { cursor, checkpoint: previousCheckpoint } = latest();
        const checkpoint = createHash('sha256')
          .update(syncCheckpointMessage(cursor + 1, previousCheckpoint, envelope))
          .digest('base64url');

        events.push({ cursor: cursor + 1, checkpoint, previousCheckpoint, envelope });
      }

      if (failure === 'after') {
        throw new Error('synthetic interruption');
      }

      return { protocol: 2, ...latest() };
    },
  } as unknown as VaultHttp;
  const original = createHouseholdLedger('MXN', owner);
  const desired: HouseholdLedger = {
    ...original,
    expenses: Array.from({ length: 80 }, (_, month) => ({
      ...expense,
      id: crypto.randomUUID(),
      date: new Date(Date.UTC(2020, month, 15)).toISOString().slice(0, 10),
    })),
  };

  try {
    const storage = await FileVaultStorage.open(directory, target.scopeId);
    const binding = newBinding(api, head.key);
    const custody = await RuntimeCustody.open(storage, binding, new TextEncoder().encode('024681'), signal);

    try {
      await custody.device.unlock(true);

      await custody.vault.initialize(binding);

      await storage.setEnrollment({ binding, anchor: head.pin });

      const open = () =>
        new VaultLedger(storage, custody, { head, records: [], roster: { householdBlocks: true } }, api, signal);
      const ledger = open();

      await ledger.sync();

      fail = 'before';

      await expect(ledger.writeObject(head, desired, 0)).rejects.toThrow('synthetic interruption');

      await expect(ledger.readHousehold()).resolves.toBeUndefined();

      expect(attempts[1]).toEqual(attempts[0]);

      fail = 'after';
      const resumed = open();

      await resumed.sync();

      await expect(resumed.writeObject(head, desired, 0)).rejects.toThrow('synthetic interruption');

      await expect(resumed.readHousehold()).resolves.toBeUndefined();

      fail = 'after';
      const publish = open();

      await publish.sync();

      await expect(publish.writeObject(head, desired, 0)).rejects.toThrow('synthetic interruption');

      const restored = await open().readHousehold();

      expect(restored?.value).toEqual({ ...desired, version: 3 });
      expect(attempts).toHaveLength(4);
      expect(syncWriteMembers(attempts[3]).map(({ envelope }) => envelope.context.objectId)).toEqual([
        householdLedgerObjectId,
      ]);
      const id = replicaId(binding.ownerId, head.key, head.key.scope);

      await expect(storage.pending(id)).resolves.toBeUndefined();
    } finally {
      custody.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
