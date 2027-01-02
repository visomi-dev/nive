import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { accountAmounts, addAccount, postMovement } from '@nive/finance';
import { expect, it, vi } from 'vitest';

import { reviewMcpImport } from './bootstrap-mcp';
import { parseFinanceArgs, readFinancePlan } from './finance-cli';
import { accountId, importFixture, importRow, movementId, request } from './finance-import.fixture';
import { runtimeImportPlanDigest, serializeRuntimeImportPlan } from './import-plan';
import { reviewInTerminal } from './terminal';

function setup() {
  const fixture = importFixture();
  const card = crypto.randomUUID();

  fixture.save(
    addAccount(fixture.ledger(), card, {
      name: 'Tarjeta de prueba',
      currency: 'MXN',
      openingMinor: '-10000',
      profile: {
        kind: 'debt',
        subtype: 'credit_card',
        paymentDay: 15,
        annualRateBps: 0,
        statementCutDay: 20,
        minimumPaymentMinor: '1000',
      },
    }),
  );
  const row = {
    ...importRow,
    date: '2020-11-15',
    kind: 'transfer' as const,
    category: null,
    transfer: { side: 'debit' as const, counterpartyAccountId: card },
  };
  const batch = {
    requestId: crypto.randomUUID(),
    groups: [{ account: { id: accountId }, rows: [row], budgets: [] }],
    paymentsInCurrentBalance: true,
  };

  return { ...fixture, batch, row, card };
}

it('carries the CLI flag through plan export, terminal decline, approval and replay', async () => {
  const { prepare, apply, batch, ledger, write, restart } = setup();
  const before = accountAmounts(ledger());

  expect(parseFinanceArgs(['import', '--batch', 'synthetic.json', '--payments-in-current-balance'])).toMatchObject({
    paymentsInCurrentBalance: true,
  });
  expect(parseFinanceArgs(['import', '--batch', 'synthetic.json'])).not.toHaveProperty('paymentsInCurrentBalance');
  expect(parseFinanceArgs(['apply', '--plan', 'synthetic-plan.json'])).toMatchObject({ path: 'synthetic-plan.json' });

  const draft = await prepare(batch);
  const loaded = readFinancePlan(JSON.parse(serializeRuntimeImportPlan(draft)));

  expect(loaded).toEqual(draft);

  if (!('batch' in loaded)) {
    throw new Error('Expected an import plan');
  }

  const review = { kind: 'import' as const, plan: loaded };
  const terminal = { isTTY: true, write: vi.fn(), question: vi.fn().mockResolvedValue('n') };

  await expect(reviewInTerminal(review, terminal)).resolves.toBeUndefined();

  expect(terminal.write.mock.calls.flat().join(' ')).toContain("These payments are already in today's balance");
  expect(terminal.write.mock.calls.flat().join(' ')).toContain('After these payments MXN -100.00');
  expect(write).not.toHaveBeenCalled();

  await expect(reviewInTerminal(review, { ...terminal, isTTY: false })).rejects.toThrow('terminal_required');

  terminal.question.mockResolvedValue('y');
  const approved = await reviewInTerminal(review, terminal);
  const digest = await runtimeImportPlanDigest(draft);

  expect(approved?.digest).toBe(digest);
  const tampered = { ...draft, batch: { ...batch, paymentsInCurrentBalance: false } };

  await expect(apply(tampered, approved?.digest)).rejects.toThrow('plan_changed');

  await expect(apply(draft, approved?.digest)).resolves.toMatchObject({ status: 'applied' });

  restart();

  await expect(apply(draft, approved?.digest)).resolves.toMatchObject({ status: 'already_applied' });

  await expect(apply(tampered)).rejects.toThrow('import_conflict');

  expect(accountAmounts(ledger())).toEqual(before);
  expect(ledger().movements).toHaveLength(1);
  expect(write).toHaveBeenCalledOnce();
});

it('binds the MCP choice to approval and exports it when approval is unavailable', async () => {
  const { client, invoke, ledger, write, batch, receivedApproval } = setup();
  const before = ledger();
  const directory = await mkdtemp(join(tmpdir(), 'nive-payment-review-'));
  const review = (input = batch) => reviewMcpImport(input, client, directory, request, invoke);

  try {
    await expect(review()).resolves.toMatchObject({ status: 'decline' });

    expect(write).not.toHaveBeenCalled();

    client.getClientCapabilities.mockReturnValue({});
    const exported = await review();

    if (!('path' in exported) || typeof exported.path !== 'string') {
      throw new Error('Expected a terminal plan');
    }

    const contents = await readFile(exported.path, 'utf8');
    const plan = readFinancePlan(JSON.parse(contents));

    expect(plan).toMatchObject({ batch: { paymentsInCurrentBalance: true } });
    expect(write).not.toHaveBeenCalled();

    client.getClientCapabilities.mockReturnValue({ elicitation: { form: {} } });
    client.elicitInput.mockResolvedValue({ action: 'accept' });

    await expect(review()).resolves.toMatchObject({ status: 'applied' });

    const message = client.elicitInput.mock.lastCall?.[0].message;

    expect(message).toContain("These payments are already in today's balance");
    expect(message).toContain('After these payments MXN -100.00');
    expect(message).toContain(receivedApproval.mock.calls[0][0]);

    await expect(review()).resolves.toMatchObject({ status: 'already_applied' });

    await expect(review({ ...batch, paymentsInCurrentBalance: false })).resolves.toMatchObject({
      error: 'import_conflict',
    });

    expect(write).toHaveBeenCalledOnce();
    expect(accountAmounts(ledger())).toEqual(accountAmounts(before));
  } finally {
    await rm(directory, { recursive: true });
  }
});

it('shows the actual balance review after MCP row selections and before committing either choice', async () => {
  const { client, invoke, ledger, save, write, batch, card, row } = setup();

  save(
    postMovement(ledger(), movementId, {
      kind: 'transfer',
      accountId,
      destinationId: card,
      date: row.date,
      amountMinor: row.amountMinor,
      note: row.note,
    }),
  );
  const before = ledger();
  const review = () => reviewMcpImport(batch, client, '/synthetic', request, invoke);

  client.elicitInput
    .mockResolvedValueOnce({ action: 'accept', content: { group_1_row_1: 'post' } })
    .mockResolvedValueOnce({ action: 'decline' });

  await expect(review()).resolves.toMatchObject({ status: 'decline' });

  expect(client.elicitInput.mock.calls[0][0].message).toContain('Choose import row actions');
  expect(client.elicitInput.mock.calls[1][0].message).toContain('After these payments MXN -92.75');
  expect(write).not.toHaveBeenCalled();

  client.elicitInput
    .mockResolvedValueOnce({ action: 'accept', content: { group_1_row_1: 'link_1' } })
    .mockResolvedValueOnce({ action: 'accept' });

  await expect(review()).resolves.toMatchObject({ status: 'applied' });

  expect(client.elicitInput.mock.lastCall?.[0].message).toContain('No selected payments qualify');
  expect(ledger().accounts).toEqual(before.accounts);
  expect(ledger().movements).toHaveLength(1);
});
