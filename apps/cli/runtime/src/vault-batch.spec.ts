import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import type { VaultHttp } from './vault-http';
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
  let offline = false;
  let loseResponse = false;
  const position = () => ({ cursor: events.length, checkpoint: events.at(-1)?.checkpoint ?? null });
  const api = {
    ownerId: head.ownerId,
    origin: 'http://localhost:8080',
    csrf: 'synthetic-csrf',
    async request(path: string, _signal: AbortSignal, body: unknown) {
      if (path.endsWith('/sync/pull')) {
        const request = syncReadSchema.parse(body);

        expect(request).toMatchObject({ protocols: [1, 2] });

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

      if (offline) {
        throw new Error('synthetic_offline');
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

      if (loseResponse) {
        throw new Error('synthetic_lost_response');
      }

      return { ...position(), protocol: write.protocol };
    },
  } as unknown as VaultHttp;

  return {
    directory,
    scope,
    head,
    signal,
    api,
    requests,
    setOffline: (value: boolean) => {
      offline = value;
    },
    loseResponse: () => {
      loseResponse = true;
    },
  };
}

it('reopens a legacy single write and acknowledges a batch after recovering its lost response', async () => {
  const { directory, scope, head, signal, api, requests, setOffline, loseResponse } = await fixture();

  setOffline(true);

  try {
    const storage = await FileVaultStorage.open(directory, scope.scopeId);
    const binding = newBinding(api, head.key);
    const pin = new TextEncoder().encode('024681');
    const id = replicaId(binding.ownerId, head.key, head.key.scope);
    const custody = await RuntimeCustody.open(storage, binding, pin, signal);

    try {
      await custody.device.unlock(true);

      await custody.vault.initialize(binding);

      await storage.setEnrollment({ binding, anchor: head.pin });

      const ledger = new VaultLedger(storage, custody, { head, records: [] }, api, signal);

      await ledger.sync();

      await expect(ledger.writeObject(head, { synthetic: true }, 0)).rejects.toThrow('synthetic_offline');
    } finally {
      custody.close();
    }

    const path = join(directory, `household-${scope.scopeId}.json`);
    const contents = await readFile(path, 'utf8');
    const snapshot = JSON.parse(contents);

    delete snapshot.outbox.version;

    await writeFile(path, JSON.stringify(snapshot));

    const reopened = await FileVaultStorage.open(directory, scope.scopeId);
    const reopenedCustody = await RuntimeCustody.open(reopened, binding, new TextEncoder().encode('024681'), signal);

    try {
      await reopenedCustody.device.unlock();

      await reopenedCustody.vault.unlock(binding);

      await expect(reopened.pending(id)).resolves.toEqual(requests[0]);

      const ledger = new VaultLedger(reopened, reopenedCustody, { head, records: [] }, api, signal);

      setOffline(false);

      await ledger.sync();

      expect(requests[1]).toEqual(requests[0]);

      await expect(reopened.pending(id)).resolves.toBeUndefined();

      const objects = ['Synthetic index', 'Synthetic movement block'].map((text) => ({
        objectId: crypto.randomUUID(),
        expectedRevision: 0,
        text,
      }));

      loseResponse();

      await expect(ledger.writeObjects(head, objects)).rejects.toThrow('synthetic_lost_response');

      await expect(reopened.pending(id)).resolves.toMatchObject({ protocol: 2 });

      const afterInterruption = await FileVaultStorage.open(directory, scope.scopeId);
      const resumedCustody = await RuntimeCustody.open(
        afterInterruption,
        binding,
        new TextEncoder().encode('024681'),
        signal,
      );

      try {
        await resumedCustody.device.unlock();

        await resumedCustody.vault.unlock(binding);

        const resumed = new VaultLedger(afterInterruption, resumedCustody, { head, records: [] }, api, signal);

        await resumed.sync();
      } finally {
        resumedCustody.close();
      }

      await expect(afterInterruption.pending(id)).resolves.toBeUndefined();

      for (const { objectId } of objects) {
        await expect(afterInterruption.revision(id, objectId)).resolves.toBe(1);
      }

      expect(requests).toHaveLength(3);
    } finally {
      reopenedCustody.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('reads v2 and migrates the first personal edit to v3 with independently recoverable blocks', async () => {
  const { directory, head, signal, api, requests } = await fixture();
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
    const v2 = post(base, '2026-01-01');

    await store.sync();

    await store.writeObjects(head, [
      { objectId: personalLedgerObjectId, expectedRevision: 0, text: JSON.stringify(v2) },
    ]);

    await expect(store.read()).resolves.toEqual(v2);

    expect(requests).toHaveLength(1);

    const updated = post(v2, '2026-02-01');

    await store.writeObject(head, updated, 1);

    expect(
      syncWriteMembers(requests[1])
        .map(({ envelope }) => envelope.context.objectId)
        .at(-1),
    ).toBe(personalLedgerObjectId);
    expect(syncWriteMembers(requests[1])).toHaveLength(3);

    const index = await storage.unit(replicaId(binding.ownerId, head.key, head.key.scope), personalLedgerObjectId);
    const bytes = await custody.vault.decrypt(index!.context, index!);

    try {
      const value = JSON.parse(new TextDecoder().decode(bytes));

      expect(value.version).toBe(3);
      expect(value.blocks).toHaveLength(2);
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
    } finally {
      reopenedCustody.close();
    }
  } finally {
    custody.close();

    await rm(directory, { recursive: true, force: true });
  }
});
