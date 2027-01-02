import { setTimeout as delay } from 'node:timers/promises';

import { addAccount } from '@nive/finance';
import { expect, it, vi } from 'vitest';

import { reviewMcpImport } from './bootstrap-mcp';
import { accountId, importFixture, importRow, request, requestId } from './finance-import.fixture';
import { reviewStatementParts, splitStatementRows } from './statement-import-parts';
import { runRetainedChange } from './vault-change-review';
import { runVaultRuntimeCommand } from './vault-command';
import { prepareLedgerImport } from './vault-ledger-import';
import { openQueuedChange } from './vault-queued-change.fixture';

vi.mock('node:timers/promises', { spy: true });

const rows = Array.from({ length: 2_001 }, (_, index) => ({
  ...importRow,
  source: { ...importRow.source, reference: `synthetic-${index}` },
  file: { digest: 'a'.repeat(64), position: { row: index + 2 } },
}));
const approve = async (digest: string) => digest;

it('keeps the approved file part after a newer save and reapplies it with the same receipt', async () => {
  const { a, b, head, failNext, outage, finish } = await openQueuedChange('Personal');

  try {
    const { ledger } = await a.ledger.readPersonalSnapshot();
    const plan = await prepareLedgerImport(
      a.ledger,
      head,
      { requestId, groups: [{ account: { id: ledger.accounts[0].id }, rows: [rows[0]], budgets: [] }] },
      { readOnly: true, rejectRecordedCfdi: false },
    );

    if (plan.status !== 'prepared') {
      throw new Error('Expected a statement part to review');
    }

    const command = { kind: 'apply-plan', plan: plan.plan } as const;

    failNext('index-before-delivery');

    await expect(runVaultRuntimeCommand(command, a.session({ command }), false, undefined, approve)).rejects.toBe(
      outage,
    );

    const { ledger: latest, revision } = await b.ledger.readPersonalSnapshot();
    const competing = addAccount(latest, crypto.randomUUID(), {
      name: 'Synthetic second account',
      currency: 'MXN',
      openingMinor: '0',
    });

    await b.ledger.writeObject(head, competing, revision);

    await a.ledger.sync();

    const { changes } = await a.ledger.changes.list();
    const [copy] = changes;

    expect(copy.state).toBe('to_review');

    await expect(
      runRetainedChange({ kind: 'changes-reapply', id: copy.id }, a.session, false, approve),
    ).resolves.toMatchObject({
      status: 'applied',
    });

    await expect(a.ledger.read()).resolves.toMatchObject({ imports: [{ id: requestId }] });

    await expect(a.ledger.changes.list()).resolves.toMatchObject({ changes: [] });
  } finally {
    await finish();
  }
});

it('keeps case-insensitive references together across a part boundary', () => {
  const last = { ...rows[2000], source: { ...importRow.source, reference: 'SYNTHETIC-0' } };
  const parts = splitStatementRows([...rows.slice(0, -1), last]);

  expect(parts.map((part) => part.length)).toEqual([2_000, 1]);
  expect(parts[0].slice(0, 2)).toEqual([rows[0], last]);
  expect(new Set(parts.flat().map((row) => row.file?.position.row)).size).toBe(rows.length);
  expect(() => splitStatementRows([...rows, rows[0]])).toThrow('import_source_conflict');
  expect(() => splitStatementRows(rows.map((row) => ({ ...row, source: importRow.source })))).toThrow(
    'file_reference_limit',
  );
});

it('waits after a rate limit, presents unresolved choices and resumes from saved receipts', async () => {
  const { client, invoke, ledger } = importFixture();
  const input = { requestId, groups: [{ account: { id: accountId }, rows, budgets: [] }] };

  // Keep the second part unresolved so a generic Accept cannot post it.
  input.groups[0].rows = [...rows.slice(0, -1), { ...rows.at(-1)!, needsReview: true }];
  vi.mocked(delay).mockResolvedValueOnce(undefined);
  invoke.mockRejectedValueOnce(new Error('rate_limited'));
  client.elicitInput.mockResolvedValueOnce({ action: 'accept' }).mockResolvedValueOnce({ action: 'accept' });

  const run = (id = requestId) =>
    reviewStatementParts({ ...input, requestId: id }, request.signal, invoke, (part, statementPart, retry) =>
      reviewMcpImport(part, client, '/synthetic', { ...request, statementPart }, retry),
    );

  await expect(run()).resolves.toMatchObject({ error: 'import_decision_required', completedParts: 1, totalParts: 2 });

  expect(delay).toHaveBeenCalledWith(60_000, undefined, { signal: request.signal });
  expect(client.elicitInput.mock.calls[0][0].message).toMatch(/(?:New |Nuevas: )2000/);
  expect(client.elicitInput.mock.calls[0][0].message.length).toBeLessThan(1000);
  expect(client.elicitInput.mock.calls[1][0].requestedSchema.required).toContain('group_1_row_1');
  expect(ledger().movements).toHaveLength(2_000);

  client.elicitInput.mockResolvedValueOnce({ action: 'accept', content: { group_1_row_1: 'skip' } });

  await expect(run()).resolves.toMatchObject({ status: 'applied', completedParts: 2, alreadyImportedRows: 2_000 });

  await expect(run(crypto.randomUUID())).resolves.toMatchObject({
    status: 'already_applied',
    alreadyImportedRows: 2_001,
  });

  expect(ledger().movements).toHaveLength(2_000);
  expect(ledger().imports).toHaveLength(2);
});
