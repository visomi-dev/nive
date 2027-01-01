import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { addAccount, emptyLedger, renameAccount } from '@nive/finance';
import { createHouseholdLedger } from '@nive/household';
import {
  syncCheckpointMessage,
  syncPendingWriteSchema,
  syncReadSchema,
  syncWriteMembers,
  vaultLocalKey,
  type MembershipHead,
  type SyncEvent,
} from '@visomi-stack/shared-db';
import { replicaId } from '@visomi-stack/web-frontend-db';
import { expect, it } from 'vitest';

import { newBinding, RuntimeCustody } from './vault-custody';
import { VaultHttpError, type VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { FileVaultStorage } from './vault-storage';

it.each(['Personal', 'Household'] as const)(
  'currently drops a deferred %s change after another device publishes, with only a generic notice',
  async (space) => {
    const directory = await mkdtemp(join(tmpdir(), 'nive-queued-conflict-'));
    const scope = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
    const head: MembershipHead = {
      ownerId: crypto.randomUUID(),
      key: { ...vaultLocalKey(scope), generation: 1 },
      pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
      members: new Map(),
      previouslyEnrolled: new Set(),
      rotating: false,
    };
    const householdScope = space === 'Household' ? scope.scopeId : undefined;
    const id = replicaId(head.ownerId, head.key, head.key.scope);
    const signal = new AbortController().signal;
    const events: SyncEvent[] = [];
    const position = () => ({ cursor: events.length, checkpoint: events.at(-1)?.checkpoint ?? null });
    const key = crypto.getRandomValues(new Uint8Array(32));
    const opened: RuntimeCustody[] = [];
    const outage = new TypeError('Synthetic push failed before delivery');
    let deferA = false;
    let attemptsA = 0;

    async function device(label: 'a' | 'b') {
      const path = join(directory, label);

      await mkdir(path, { mode: 0o700 });

      const api = {
        ownerId: head.ownerId,
        origin: 'https://synthetic.example.test',
        csrf: 'synthetic-csrf',
        async request(route: string, _signal: AbortSignal, body: unknown) {
          if (route.endsWith('/sync/pull')) {
            const request = syncReadSchema.parse(body);

            return {
              protocol: 2,
              epoch: 1,
              generation: 1,
              phase: 'ready',
              writerAccepted: events.length,
              more: false,
              head: position(),
              events: events.slice(request.head.cursor),
            };
          }

          expect(route).toMatch(/\/sync\/push$/);

          if (label === 'a') {
            attemptsA++;

            if (deferA) {
              throw outage;
            }
          }

          const { protocols: _protocols, ...payload } = body as Record<string, unknown>;
          const write = syncPendingWriteSchema.parse(payload);

          if (write.head.cursor !== position().cursor || write.head.checkpoint !== position().checkpoint) {
            throw new VaultHttpError(409, 'sync_conflict');
          }

          for (const { envelope } of syncWriteMembers(write)) {
            const { cursor: before, checkpoint: previousCheckpoint } = position();
            const cursor = before + 1;
            const checkpoint = createHash('sha256')
              .update(syncCheckpointMessage(cursor, previousCheckpoint, envelope))
              .digest('base64url');

            events.push({ cursor, checkpoint, previousCheckpoint, envelope });
          }

          return { protocol: write.protocol, ...position() };
        },
      } satisfies Pick<VaultHttp, 'ownerId' | 'origin' | 'csrf' | 'request'>;
      const storage = await FileVaultStorage.open(path, householdScope);
      const binding = newBinding(api as VaultHttp, head.key);
      const custody = await RuntimeCustody.open(storage, binding, new TextEncoder().encode('024681'), signal);

      opened.push(custody);

      await custody.device.unlock(true);

      await custody.vault.install(binding, Uint8Array.from(key));

      await storage.setEnrollment({ binding, anchor: head.pin });

      const membership = { head, records: [], roster: { householdBlocks: true, householdAccounts: true as const } };
      const ledger = new VaultLedger(storage, custody, membership, api as VaultHttp, signal);

      return { path, storage, ledger };
    }

    const accountId = crypto.randomUUID();
    const base = addAccount(emptyLedger(), accountId, { name: 'Original', currency: 'MXN', openingMinor: '0' });
    const value = (name: string) =>
      space === 'Personal'
        ? renameAccount(base, accountId, name)
        : { ...createHouseholdLedger('MXN', { id: head.ownerId, name: 'Synthetic owner' }, name), version: 3 };

    try {
      const a = await device('a');
      const b = await device('b');

      await a.ledger.sync();

      await a.ledger.writeObject(head, value('Original'), 0);

      await b.ledger.sync();

      const initialPosition = position();

      deferA = true;

      await expect(a.ledger.writeObject(head, value('Device A change'), 1)).rejects.toBe(outage);

      const queued = await a.storage.pending(id);

      expect(queued).toBeDefined();
      expect(position()).toEqual(initialPosition);

      const winner = value('Device B change');

      await b.ledger.writeObject(head, winner, 1);

      deferA = false;
      const attemptsBeforeSync = attemptsA;

      await a.ledger.sync();

      expect(attemptsA).toBe(attemptsBeforeSync);

      await expect(a.ledger.readObject()).resolves.toEqual({
        revision: 2,
        value: winner,
        ...(space === 'Household' && { blocksEnabled: true }),
      });

      await expect(a.ledger.discardPendingBatch()).resolves.toEqual({ status: 'no_pending_batch' });

      const reopened = await FileVaultStorage.open(a.path, householdScope);

      await expect(reopened.pending(id)).resolves.toBeUndefined();

      expect(reopened.batchNotices).toEqual([
        { code: 'sync_batch_discarded', operationId: queued?.operationId, id: expect.any(String) },
      ]);
    } finally {
      key.fill(0);
      opened.forEach((custody) => custody.close());

      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);
