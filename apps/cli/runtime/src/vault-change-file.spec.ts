import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { vaultLocalKey } from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';

import { captureChangeGuards, changedEntryReview } from './vault-change-details';
import { changeChunkBytes, maxSavedChanges } from './vault-change-file';
import { retainedCommand } from './vault-change-protocol';
import { VaultChanges } from './vault-changes';
import { newBinding, RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { finishLedgerCleanup } from './vault-outbox';
import { FileVaultStorage } from './vault-storage';

it('stores a large Household import as one copy, refuses a seventeenth and reports copies after key removal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-change-limit-'));
  const scopeId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const signal = new AbortController().signal;
  const api = { ownerId, origin: 'https://example.test' } as VaultHttp;
  const key = {
    ...vaultLocalKey({ product: 'synthetic-example', tenantId: crypto.randomUUID(), scopeId }),
    generation: 1,
  };
  const binding = newBinding(api, key);
  const storage = await FileVaultStorage.open(directory, scopeId);
  const custody = await RuntimeCustody.open(storage, binding, new TextEncoder().encode('024681'), signal);

  try {
    await custody.device.unlock(true);

    await storage.setEnrollment({ binding, anchor: { epoch: 1, checkpoint: 'A'.repeat(43) } });

    const command = retainedCommand.parse({
      kind: 'household-import',
      scopeId,
      rows: Array.from({ length: 4200 }, () => ({
        kind: 'add-expense',
        currency: 'MXN',
        value: {
          id: crypto.randomUUID(),
          payerId: ownerId,
          amountMinor: '1200',
          date: '2026-12-02',
          description: '📄'.repeat(65),
        },
      })),
    });
    const large = { command, description: 'Import 4200 Household entries', generatedIds: [], guards: [] };
    const changes = new VaultChanges(storage, custody);

    expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(changeChunkBytes);

    const first = await changes.start(large);
    const small = {
      ...large,
      command: retainedCommand.parse({
        kind: 'household-write',
        operations: [
          {
            kind: 'add-expense',
            value: {
              id: crypto.randomUUID(),
              payerId: ownerId,
              amountMinor: '1200',
              date: '2026-12-02',
              description: 'Demo market',
            },
          },
        ],
      }),
    };

    for (let index = 1; index < maxSavedChanges; index++) {
      await changes.start(small);
    }

    const path = join(directory, ['household-', scopeId, '.json.changes'].join(''));
    const original = await readFile(path, 'utf8');

    await expect(changes.start(small)).rejects.toThrow('changes_full');

    await expect(readFile(path, 'utf8')).resolves.toBe(original);

    await expect(changes.get(first)).resolves.toMatchObject({ payload: large });

    await storage.reset(true);

    custody.close();

    const locked = await new VaultChanges(storage).list();

    expect(locked.changes).toHaveLength(maxSavedChanges);
    expect(locked.changes.every(({ state }) => state === 'unavailable')).toBe(true);

    await expect(readFile(path, 'utf8')).resolves.toBe(original);
  } finally {
    custody.close();

    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

it.each(['edit_transaction', 'void_transaction'] as const)(
  'shows current and proposed values for a competing %s',
  (kind) => {
    const movementId = crypto.randomUUID();
    const command = retainedCommand.parse({
      kind: 'finance-write',
      requestId: crypto.randomUUID(),
      operation:
        kind === 'edit_transaction' ? { kind, movementId, changes: { note: 'My edit' } } : { kind, movementId },
    });
    const ledger = (note: string, voided = false) => ({
      movements: [{ id: movementId, note, amountMinor: '25000', voided }],
    });
    const guards = captureChangeGuards(
      command,
      ledger('Original'),
      ledger('My proposed value', kind === 'void_transaction'),
    );

    expect(changedEntryReview(guards, ledger('Original'))).toEqual([]);
    expect(changedEntryReview(guards, ledger('Other device'))).toEqual([
      expect.stringContaining('changed since you edited it'),
      expect.stringContaining('Other device'),
      expect.stringContaining('My proposed value'),
    ]);
  },
);

it('reports a confirmed change as saved when retirement fails', async () => {
  const failure = new Error('Synthetic retirement outage');
  const cleanup = () => Promise.reject(failure);

  await expect(finishLedgerCleanup(cleanup, true)).resolves.toBeUndefined();

  await expect(finishLedgerCleanup(cleanup, false)).rejects.toBe(failure);
});
