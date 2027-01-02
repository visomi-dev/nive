import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { addAccount, emptyLedger, renameAccount } from '@nive/finance';
import { changeHouseholdLedger, createHouseholdLedger } from '@nive/household';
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
import { expect } from 'vitest';

import { newBinding, RuntimeCustody } from './vault-custody';
import { VaultHttpError, type VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { ChangeIntent } from './vault-changes';
import type { VaultLedgerSession } from './vault-ledger-session';
import type { Roster } from './vault-membership';
import { FileVaultStorage } from './vault-storage';

export async function stageChange(ledger: VaultLedger, head: MembershipHead, command: ChangeIntent['command']) {
  if (command.kind === 'finance-write') {
    return ledger.change(head, { requestId: command.requestId, operations: [command.operation] });
  }

  if (command.kind === 'household-write' && command.operations[0].kind === 'add-expense') {
    const saved = await ledger.readHousehold();

    if (!saved) {
      throw new Error('Missing Household fixture');
    }

    return ledger.writeObject(head, changeHouseholdLedger(saved.value, command.operations[0]), saved.revision);
  }

  throw new Error('invalid test command');
}

export async function openQueuedChange(space: 'Personal' | 'Household') {
  const directory = await mkdtemp(join(tmpdir(), 'nive-queued-conflict-'));
  const scope = {
    product: 'synthetic-example' as const,
    tenantId: crypto.randomUUID(),
    scopeId: crypto.randomUUID(),
  };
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

  type Failure = 'index-before-delivery' | 'index-lost-reply' | 'stage-before-delivery' | 'stage-lost-reply';
  let failure: Failure | undefined;
  const requests: PendingWrite[] = [];
  const accountId = crypto.randomUUID();
  const entryId = crypto.randomUUID();
  const expense = { date: '2026-12-28', amountMinor: '25000' };
  const intent: ChangeIntent = {
    command: householdScope
      ? {
          kind: 'household-write',
          operations: [
            {
              kind: 'add-expense',
              value: { ...expense, id: entryId, payerId: head.ownerId, description: 'Demo Pharmacy' },
            },
          ],
        }
      : {
          kind: 'finance-write',
          requestId: crypto.randomUUID(),
          operation: {
            kind: 'add_transaction',
            movementId: entryId,
            movement: { ...expense, kind: 'expense', accountId, note: 'Demo Pharmacy' },
          },
        },
  };

  function interrupt(label: 'a' | 'b', mode: Failure) {
    if (!(label === 'a' && failure === mode)) {
      return;
    }

    failure = undefined;

    throw outage;
  }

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

        if (route.endsWith('/devices/household/participants')) {
          return [];
        }

        expect(route).toMatch(/\/sync\/push$/);

        const { protocols: _protocols, ...payload } = body as Record<string, unknown>;
        const write = syncPendingWriteSchema.parse(payload);
        const members = syncWriteMembers(write);
        const index = members.some(({ envelope }) => envelope.context.objectId === rootId);

        if (label === 'a') {
          requests.push(write);
        }

        interrupt(label, index ? 'index-before-delivery' : 'stage-before-delivery');

        if (write.head.cursor !== position().cursor || write.head.checkpoint !== position().checkpoint) {
          throw new VaultHttpError(409, 'sync_conflict');
        }

        for (const { envelope } of members) {
          const { cursor: before, checkpoint: previousCheckpoint } = position();
          const cursor = before + 1;
          const checkpoint = createHash('sha256')
            .update(syncCheckpointMessage(cursor, previousCheckpoint, envelope))
            .digest('base64url');

          events.push({ cursor, checkpoint, previousCheckpoint, envelope });
        }

        interrupt(label, index ? 'index-lost-reply' : 'stage-lost-reply');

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

    const roster = { householdBlocks: true, householdAccounts: true as const } as Roster;
    const membership = { head, records: [], roster };
    const newLedger = (change?: ChangeIntent) =>
      new VaultLedger(storage, custody, membership, api as VaultHttp, { signal, intent: change });
    const ledger = newLedger();
    const session = (change?: ChangeIntent): VaultLedgerSession => ({
      api: api as VaultHttp,
      custody,
      signal,
      intent: change,
      load: async () => ({ membership, replica: newLedger(change) }),
    });

    return { path, storage, ledger, custody, newLedger, session };
  }

  const base = addAccount(emptyLedger(), accountId, { name: 'Original', currency: 'MXN', openingMinor: '0' });
  const value = (name: string) =>
    space === 'Personal'
      ? renameAccount(base, accountId, name)
      : { ...createHouseholdLedger('MXN', { id: head.ownerId, name: 'Synthetic owner' }, name), version: 3 };

  let rootId: string | undefined;

  async function finish() {
    key.fill(0);
    opened.forEach((custody) => custody.close());

    await rm(directory, { recursive: true, force: true });
  }

  try {
    const a = await device('a');
    const b = await device('b');

    await a.ledger.sync();

    await a.ledger.writeObject(head, value('Original'), 0);

    await b.ledger.sync();

    rootId = events.at(-1)?.envelope.context.objectId;
    const initialPosition = position();
    const ledger = a.newLedger(intent);
    const path = join(a.path, householdScope ? `household-${householdScope}.json` : 'vault.json');

    await ledger.sync();

    return {
      a,
      b,
      head,
      householdScope,
      id,
      signal,
      events,
      position,
      initialPosition,
      ledger,
      path,
      requests,
      intent,
      entryId,
      outage,
      value,
      finish,
      failNext: (mode: Failure) => {
        failure = mode;
      },
    };
  } catch (error) {
    await finish();

    throw error;
  }
}
