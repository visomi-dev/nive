import { randomUUID } from 'node:crypto';

import { addAccount, emptyLedger, postMovement, type ImportBatch, type ImportRow } from '@nive/finance';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { reviewMcpImport } from './bootstrap-mcp';
import { formatFinanceResult } from './finance-cli';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { callVault } from './vault-socket';
import type { FileVaultStorage } from './vault-storage';

it('reports overlapping bank charges for explicit review through the runtime and MCP', async () => {
  const accountId = randomUUID();
  const signal = new AbortController().signal;
  const head: MembershipHead = {
    ownerId: accountId,
    key: { ...vaultLocalKey({ tenantId: accountId, scopeId: randomUUID() }), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const custody = { binding: { key: head.key }, vault: { writer: { begin: vi.fn() } } } as unknown as RuntimeCustody;
  const vault = new VaultLedger({} as FileVaultStorage, custody, { head, records: [] }, {} as VaultHttp, signal);
  const charge = { kind: 'expense', accountId, amountMinor: '725', date: '2026-10-12', note: 'Edited note' } as const;
  const ledger = postMovement(
    addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }),
    randomUUID(),
    charge,
  );
  const read = vi.spyOn(vault, 'read').mockResolvedValue(ledger);
  const client = { getClientCapabilities: vi.fn(), elicitInput: vi.fn() };
  const invoke = vi.fn<typeof callVault>(async (_directory, command) => {
    if (command.kind !== 'prepare-import') {
      throw new Error('unexpected_command');
    }

    return vault.prepareImport(command.batch);
  });
  const rows = ['synthetic-1', 'synthetic-2'].map((reference, index): ImportRow => ({
    source: { format: 'csv', row: index + 2, reference },
    kind: charge.kind,
    amountMinor: charge.amountMinor,
    date: charge.date,
    note: 'Statement description',
    currency: 'MXN',
    category: 'Books',
    needsReview: false,
  }));
  const batch: ImportBatch = { requestId: randomUUID(), groups: [{ account: { id: accountId }, rows, budgets: [] }] };
  const result = await reviewMcpImport(batch, client, '/synthetic', { requestId: 4, signal }, invoke);

  expect(result).toEqual({ status: 'needs_review', unresolved: [{ group: 1, account: false, rows: [1, 2] }] });
  expect('unresolved' in result && formatFinanceResult(result, false)).toContain(
    'Use the browser importer to post, skip, or link',
  );
  expect(invoke).toHaveBeenCalledExactlyOnceWith('/synthetic', { kind: 'prepare-import', batch }, signal);
  expect(read).toHaveBeenCalledOnce();
  expect(client.elicitInput).not.toHaveBeenCalled();
  expect(ledger.movements).toHaveLength(1);
  expect(ledger.imports).toEqual([]);
});
