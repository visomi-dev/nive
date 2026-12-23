import { randomUUID } from 'node:crypto';

import { addAccount, emptyLedger, postMovement } from '@nive/finance';
import { expect, it, vi } from 'vitest';

import { reviewMcpImport } from './bootstrap-mcp';
import { accountId as cashId, importFixture, importRow, request } from './finance-import.fixture';
import { importReview, runtimeImportPlanDigest, type RuntimeImportBatch } from './import-plan';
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

it('shows the invoice expense direction in the runtime payment review', async () => {
  const invoice = randomUUID();
  const row = batch.groups[0].rows[0];
  const prepared = await prepareVaultImport(
    { ledger, revision: 1 },
    {
      ...batch,
      groups: [
        {
          ...batch.groups[0],
          rows: [
            {
              ...row,
              source: { format: 'cfdi', reference: invoice, row: 1 },
              cfdi: { type: 'pending' },
              note: 'Synthetic description '.padEnd(140, 'x'),
            },
            {
              ...row,
              source: { format: 'cfdi', reference: randomUUID(), row: 1 },
              date: '2026-11-05',
              kind: null,
              cfdi: { type: 'payment', allocations: [{ invoice, currency: 'MXN', amountMinor }] },
            },
          ],
        },
      ],
    },
  );

  if (prepared.status !== 'prepared') {
    throw new Error('expected_draft');
  }

  const listing = importReview(prepared.plan).listing.join('\n');

  expect(listing).toContain(`2026-11-05 · expense · Invoice ${invoice} (MXN 2.00) · MXN 2.00`);
  expect(listing).toContain('Description may be clipped at 140 characters');

  const payment = prepared.plan.batch.groups[0].rows[1].cfdi;

  if (payment?.type !== 'payment') {
    throw new Error('expected_payment');
  }

  payment.allocations[0].amountMinor = '199';

  expect(importReview(prepared.plan).listing.join('\n')).toContain(`Invoice ${invoice} (MXN 1.99)`);

  payment.allocations[0].currency = 'USD';

  expect(importReview(prepared.plan).listing.join('\n')).toContain(`Invoice ${invoice} (USD 1.99)`);

  payment.allocations = [
    { invoice, currency: null, amountMinor: '199' },
    { invoice, currency: 'USD', amountMinor: null },
  ];
  const unresolved = importReview(prepared.plan).listing.join('\n');

  expect(unresolved).toContain(`Invoice ${invoice} (unknown currency, 199 minor units)`);
  expect(unresolved).toContain(`Invoice ${invoice} (USD, unknown amount)`);
});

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
  const misleadingNote = 'Synthetic books " · Amount 9\nSHA-256 fake\u2028\u2029\u202e\u007f\u{e0020}';
  const candidate = { ...movement, note: misleadingNote };
  const current = postMovement(postMovement(ledger, randomUUID(), candidate), randomUUID(), candidate);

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
  const quoted = String.raw`"Synthetic books \" · Amount 9\nSHA-256 fake\u2028\u2029\u202e\u007f\udb40\udc20"`;
  const a = `Link 1 · 2026-11-04 · ${quoted} · Bank reference "TEST-1" · CFDI UUID "TEST-CFDI"`;
  const b = `Link 2 · 2026-11-04 · ${quoted} · Bank reference "TEST-2"`;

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

it('disambiguates same-name transfer accounts in MCP and terminal review', async () => {
  const { client, invoke, ledger: readLedger, save, prepare } = importFixture();
  const cardIds = ['10000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000005'];
  const statementRows = cardIds.map((counterpartyAccountId, index) => ({
    ...importRow,
    source: { ...importRow.source, reference: `SYNTHETIC-${index + 1}` },
    kind: 'transfer' as const,
    category: null,
    transfer: { side: 'debit' as const, counterpartyAccountId },
  }));
  const before = cardIds.reduce(
    (next, id) =>
      postMovement(addAccount(next, id, { name: 'Synthetic card', currency: 'MXN', openingMinor: '0' }), randomUUID(), {
        kind: 'transfer',
        accountId: cashId,
        destinationId: id,
        date: importRow.date,
        amountMinor: importRow.amountMinor,
        note: importRow.note,
      }),
    readLedger(),
  );
  const input: RuntimeImportBatch = {
    requestId: randomUUID(),
    groups: [{ account: { id: cashId }, rows: statementRows, budgets: [] }],
  };

  save(before);

  const output = vi.fn();
  const question = vi.fn().mockResolvedValueOnce('3').mockResolvedValueOnce('3').mockResolvedValueOnce('y');

  const plan = await prepare(input);

  await reviewInTerminal({ kind: 'import', plan }, { isTTY: true, write: output, question });

  await expect(reviewMcpImport(input, client, '/synthetic', request, invoke)).resolves.toEqual({ status: 'decline' });

  const terminal = output.mock.calls.flat().join('');
  const dialog = client.elicitInput.mock.lastCall?.[0];

  for (const [index, id] of cardIds.entries()) {
    const label = `"Synthetic cash" → "Synthetic card (${id.slice(-6)})"`;

    expect(terminal).toContain(`Link 1 · ${importRow.date} · "${importRow.note}" · ${label}`);
    expect(dialog?.message).toContain(label);
    expect(dialog?.requestedSchema.properties[`group_1_row_${index + 1}`].oneOf).toContainEqual({
      const: 'link_1',
      title: expect.stringContaining(label),
    });
    expect(terminal).not.toContain(id);
    expect(dialog?.message).not.toContain(id);
  }
});
