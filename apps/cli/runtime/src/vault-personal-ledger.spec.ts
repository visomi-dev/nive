import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  addAccount,
  emptyLedger,
  LedgerUpgradeRequired,
  parseLedger,
  personalLedgerObjectId,
  postMovement,
} from '@nive/finance';
import {
  syncCheckpointMessage,
  syncPendingWriteSchema,
  syncReadSchema,
  syncWriteMembers,
  vaultLocalKey,
  type MembershipHead,
  type SyncEvent,
} from '@visomi-stack/shared-db';
import { replicaId, type PendingWrite } from '@visomi-stack/web-frontend-db';
import { expect, it } from 'vitest';

import { newBinding, RuntimeCustody } from './vault-custody';
import { VaultHttpError, type VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { FileVaultStorage } from './vault-storage';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'nive-batch-'));
  const scope = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
  const head: MembershipHead = {
    ownerId: crypto.randomUUID(),
    key: { ...vaultLocalKey(scope), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const signal = new AbortController().signal;
  const events: SyncEvent[] = [];
  const requests: PendingWrite[] = [];
  let rejectSingle = false;
  const position = () => ({ cursor: events.length, checkpoint: events.at(-1)?.checkpoint ?? null });
  const api = {
    ownerId: head.ownerId,
    origin: 'http://localhost:8080',
    csrf: 'synthetic-csrf',
    async request(path: string, _signal: AbortSignal, body: unknown) {
      if (path.endsWith('/sync/pull')) {
        const request = syncReadSchema.parse(body);

        expect(request).toMatchObject({ protocols: [1, 2] });

        if (request.capacity && request.capacity.bytes * 2 > 64 * 1024 * 1024) {
          throw new VaultHttpError(413, 'quota_exceeded');
        }

        return {
          protocol: 2,
          generation: 1,
          epoch: 1,
          phase: 'ready',
          writerAccepted: events.length,
          more: false,
          head: position(),
          events: events.slice(request.head.cursor),
        };
      }

      expect(path).toMatch(/\/sync\/push$/);
      const { protocols, ...payload } = body as PendingWrite & { protocols?: number[] };
      const write = syncPendingWriteSchema.parse(payload);

      requests.push(write);

      if (rejectSingle && write.protocol === 1) {
        throw new VaultHttpError(413, 'quota_exceeded');
      }

      if (write.protocol === 2) {
        expect(protocols).toEqual([2]);
      }

      for (const { envelope } of syncWriteMembers(write)) {
        const before = position();
        const cursor = before.cursor + 1;

        expect(envelope.context.previousCheckpoint).toBe(before.checkpoint);
        const checkpoint = createHash('sha256')
          .update(syncCheckpointMessage(cursor, before.checkpoint, envelope))
          .digest('base64url');

        events.push({ cursor, checkpoint, previousCheckpoint: before.checkpoint, envelope });
      }

      return { ...position(), protocol: write.protocol };
    },
  } as unknown as VaultHttp;

  return {
    directory,
    head,
    signal,
    api,
    requests,
    rejectSingleWrites: (value: boolean) => {
      rejectSingle = value;
    },
  };
}

it.each([
  { scenario: 'an atomic migration', months: 1, exceedsQuota: false },
  { scenario: 'a staged migration', months: 80, exceedsQuota: false },
  { scenario: 'a rejected migration', months: 800, exceedsQuota: true },
])(
  'keeps the Personal ledger readable after $scenario',
  async ({ months, exceedsQuota }) => {
    const { directory, head, signal, api, requests, rejectSingleWrites } = await fixture();
    const binding = newBinding(api, head.key);
    const storage = await FileVaultStorage.open(directory);
    const custody = await RuntimeCustody.open(storage, binding, new TextEncoder().encode('024681'), signal);

    try {
      await custody.device.unlock(true);

      await custody.vault.initialize(binding);

      await storage.setEnrollment({ binding, anchor: head.pin });

      const store = new VaultLedger(storage, custody, { head, records: [] }, api, signal);
      const accountId = crypto.randomUUID();
      const base = addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });
      const post = (ledger: typeof base, date: string) =>
        postMovement(ledger, crypto.randomUUID(), {
          accountId,
          kind: 'expense',
          amountMinor: '50',
          note: 'Synthetic',
          date,
        });
      const v2 = Array.from({ length: months }, (_, n) => `${2026 + n}-01-01`).reduce(post, base);

      await store.sync();

      await store.writeObjects(head, [
        { objectId: personalLedgerObjectId, expectedRevision: 0, text: JSON.stringify(v2) },
      ]);

      await expect(store.read()).resolves.toEqual(v2);

      expect(requests).toHaveLength(1);

      const updated = post(v2, '2026-02-01');

      if (exceedsQuota) {
        await expect(store.writeObject(head, updated, 1)).rejects.toThrow('ledger_quota_exceeded');

        expect(requests).toHaveLength(1);

        await expect(store.read()).resolves.toEqual(v2);

        return;
      }

      await store.writeObject(head, updated, 1);

      const published = requests.slice(1).flatMap((write) => syncWriteMembers(write));

      expect(published.at(-1)?.envelope.context.objectId).toBe(personalLedgerObjectId);
      expect(published).toHaveLength(months + 2);
      expect(requests.length > 2).toBe(months > 1);

      const index = await storage.unit(replicaId(binding.ownerId, head.key, head.key.scope), personalLedgerObjectId);
      const bytes = await custody.vault.decrypt(index!.context, index!);

      try {
        const value = JSON.parse(new TextDecoder().decode(bytes));

        expect(value.version).toBe(5);
        expect(value.blocks).toHaveLength(months + 1);
        expect(() => parseLedger(value)).toThrow(LedgerUpgradeRequired);
      } finally {
        bytes.fill(0);
      }

      const reopened = await FileVaultStorage.open(directory);
      const reopenedCustody = await RuntimeCustody.open(reopened, binding, new TextEncoder().encode('024681'), signal);

      try {
        await reopenedCustody.device.unlock();

        await reopenedCustody.vault.unlock(binding);

        const reader = new VaultLedger(reopened, reopenedCustody, { head, records: [] }, api, signal);

        await expect(reader.readObject()).resolves.toEqual({ revision: 2, value: updated });

        if (months === 1) {
          const renamed = {
            ...updated,
            accounts: updated.accounts.map((account) => ({ ...account, name: 'Renamed' })),
          };

          rejectSingleWrites(true);

          await expect(reader.writeObject(head, renamed, 2)).rejects.toThrow('sync_write_quota_exceeded');

          expect(requests.at(-1)?.protocol).toBe(1);

          await expect(reader.initialize(head)).resolves.toBeUndefined();

          await expect(reader.discardPendingBatch()).resolves.toEqual({ status: 'pending_batch_discarded' });

          await expect(reader.readObject()).resolves.toEqual({ revision: 2, value: updated });

          rejectSingleWrites(false);

          await expect(reader.writeObject(head, renamed, 2)).resolves.toBeUndefined();

          await expect(reader.readObject()).resolves.toEqual({ revision: 3, value: renamed });
        }
      } finally {
        reopenedCustody.close();
      }
    } finally {
      custody.close();

      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);
