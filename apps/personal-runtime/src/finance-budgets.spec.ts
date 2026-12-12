import { addAccount, emptyLedger, postMovement, setBudget } from '@nive/finance';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { runFinanceTool } from './finance-mcp';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { callVault } from './vault-socket';
import type { FileVaultStorage } from './vault-storage';

const accountId = '10000000-0000-4000-8000-000000000001';
const movementId = '10000000-0000-4000-8000-000000000002';
const signal = new AbortController().signal;

it('reads an expense-only historical budget period through the CLI and MCP', async () => {
  const head: MembershipHead = {
    ownerId: accountId,
    key: { ...vaultLocalKey({ tenantId: accountId, scopeId: movementId }), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const custody = { binding: { key: head.key }, vault: { writer: { begin: vi.fn() } } } as unknown as RuntimeCustody;
  const vault = new VaultLedger({} as FileVaultStorage, custody, { head, records: [] }, {} as VaultHttp, signal);
  const account = { name: 'Synthetic cash', currency: 'MXN' as const, openingMinor: '0' };
  const budget = { accountId, month: '2024-01', category: 'Books', limitMinor: '500', basisMonths: [] };
  const ledger = postMovement(
    setBudget(addAccount(emptyLedger(), accountId, account), budget),
    movementId,
    { kind: 'expense', accountId, amountMinor: '250', date: '2024-03-15', note: '' },
    'Books',
  );

  vi.spyOn(vault, 'readObject').mockResolvedValue({ value: ledger, revision: 1 });
  const month = '2024-03';
  const query = { query: 'budgets', month } as const;
  const reply = await vault.query(query);
  const invoke = vi.fn<typeof callVault>().mockImplementation(async (_directory, command) => {
    if (command.kind !== 'finance-read') {
      throw new Error('unexpected_command');
    }

    return vault.query(command.read);
  });

  expect(parseFinanceArgs(['budget', 'list', '--month', month])).toEqual({ json: false, read: query });
  expect(reply).toMatchObject({
    status: 'ok',
    data: { budgets: [{ plannedMinor: '0', carryoverMinor: '0', spentMinor: '250', availableMinor: '-250' }] },
  });
  expect(formatFinanceResult(reply, false)).toContain('Spent MXN 2.50 · Carryover MXN 0.00 · Available MXN -2.50');
  expect(JSON.parse(formatFinanceResult(reply, true))).toEqual(reply);

  await expect(runFinanceTool('nive_list_budgets', { month }, '/synthetic', signal, invoke)).resolves.toEqual(reply);
});
