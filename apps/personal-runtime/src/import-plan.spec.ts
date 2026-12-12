import { randomUUID } from 'node:crypto';

import { addAccount, emptyLedger, postMovement } from '@nive/finance';
import { expect, it, vi } from 'vitest';

import { reviewMcpImport } from './bootstrap-mcp';
import { runtimeImportPlanDigest, type RuntimeImportBatch } from './import-plan';
import { reviewInTerminal } from './terminal';
import { prepareVaultImport } from './vault-import';
import type { callVault } from './vault-socket';

const accountId = randomUUID();
const ledger = addAccount(emptyLedger(), accountId, { name: 'Synthetic account', currency: 'MXN', openingMinor: '0' });
const movement = {
  accountId,
  kind: 'expense' as const,
  amountMinor: '200',
  date: '2026-11-04',
  note: 'Synthetic books',
};
const { kind, amountMinor, date, note } = movement;
const batch: RuntimeImportBatch = {
  requestId: randomUUID(),
  groups: [
    {
      account: { id: accountId },
      rows: [
        {
          source: { format: 'csv' },
          kind,
          amountMinor,
          date,
          note,
          currency: 'MXN',
          category: null,
          needsReview: false,
        },
      ],
      budgets: [],
    },
  ],
};

it('asks terminal users to approve the displayed plan digest when there are no selections', async () => {
  const prepared = await prepareVaultImport({ ledger, revision: 1 }, batch);

  if (prepared.status !== 'prepared') {
    throw new Error('expected_draft');
  }

  const write = vi.fn();
  const digest = await runtimeImportPlanDigest(prepared.plan);
  const approved = await reviewInTerminal(
    { kind: 'import', plan: prepared.plan },
    {
      isTTY: true,
      write,
      question: vi.fn().mockResolvedValue('y'),
    },
  );

  expect(approved).toEqual({ draft: prepared.plan, digest, selections: {} });
  expect(write.mock.calls.flat().join('')).toContain(`\nSHA-256 ${digest}\n`);
});

it('shows the bank references and CFDI UUIDs of otherwise identical candidates in MCP and TTY', async () => {
  const current = postMovement(postMovement(ledger, randomUUID(), movement), randomUUID(), movement);

  current.movements[0].sources = [
    { format: 'csv', reference: 'TEST-1' },
    { format: 'cfdi', reference: 'TEST-CFDI' },
  ];
  current.movements[1].sources = [{ format: 'csv', reference: 'TEST-2' }];
  const prepared = await prepareVaultImport({ ledger: current, revision: 1 }, batch);

  if (prepared.status !== 'prepared') {
    throw new Error('expected_draft');
  }

  const client = {
    getClientCapabilities: vi.fn().mockReturnValue({ elicitation: { form: {} } }),
    elicitInput: vi.fn().mockResolvedValue({ action: 'decline' }),
  };
  const invoke = vi.fn<typeof callVault>().mockResolvedValue(prepared);
  const a = 'Link 1 · 2026-11-04 · Synthetic books · Bank reference TEST-1 · CFDI UUID TEST-CFDI';
  const b = 'Link 2 · 2026-11-04 · Synthetic books · Bank reference TEST-2';

  await reviewMcpImport(batch, client, '/synthetic', { requestId: 1, signal: new AbortController().signal }, invoke);

  expect(client.elicitInput.mock.lastCall?.[0].requestedSchema.properties.group_1_row_1.oneOf).toEqual([
    { const: 'post', title: 'Post' },
    { const: 'skip', title: 'Skip' },
    { const: 'link_1', title: a },
    { const: 'link_2', title: b },
  ]);

  const write = vi.fn();

  await reviewInTerminal(
    { kind: 'import', plan: prepared.plan },
    {
      isTTY: true,
      write,
      question: vi.fn().mockResolvedValue('q'),
    },
  );

  const output = write.mock.calls.flat().join('');

  expect(output).toContain(a);
  expect(output).toContain(b);
});
