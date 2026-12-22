import { recordPendingInvoice } from './import-cfdi-settlement';
import { applyImportReconciliation } from './import-reconciliation-apply';
import { classifyImportReconciliation, validateImportReconciliation } from './import-reconciliation';
import type { ImportRow } from './imports';
import { addAccount, emptyLedger, postMovement } from './ledger';

const firstAccount = crypto.randomUUID();
const secondAccount = crypto.randomUUID();
const firstInvoice = crypto.randomUUID();
const secondInvoice = crypto.randomUUID();
const paymentId = crypto.randomUUID();
const movementId = crypto.randomUUID();
const bankReference = 'SYNTHETIC-PAYMENT';
const customer = 'QQQ010101Q90';
const paymentDate = '2026-11-10';
const paymentAmount = '5000';

function invoice(reference: string): ImportRow {
  return {
    kind: 'income',
    date: '2026-10-12',
    currency: 'MXN',
    amountMinor: '6247',
    note: 'Synthetic invoice',
    category: null,
    needsReview: false,
    source: { format: 'cfdi', reference, row: 1 },
    cfdi: { type: 'pending' },
  };
}

const payment: ImportRow = {
  ...invoice(paymentId),
  kind: null,
  date: paymentDate,
  amountMinor: paymentAmount,
  cfdi: {
    type: 'payment',
    operationReference: bankReference,
    counterparty: { rfc: customer },
    allocations: [
      { invoice: firstInvoice, currency: 'MXN', amountMinor: '3000' },
      { invoice: secondInvoice, currency: 'MXN', amountMinor: '2000' },
    ],
  },
};

const bank: ImportRow = {
  ...payment,
  kind: 'income',
  note: customer,
  source: { format: 'csv', reference: bankReference },
  cfdi: undefined,
};

const empty = () => {
  const ledger = addAccount(emptyLedger(), firstAccount, {
    name: 'Synthetic first',
    currency: 'MXN',
    openingMinor: '0',
  });

  return addAccount(ledger, secondAccount, { name: 'Synthetic second', currency: 'MXN', openingMinor: '0' });
};

const paymentEvidence = (amountMinor: string) => ({ uuid: paymentId, row: 1, date: paymentDate, amountMinor });

it.each([firstAccount, secondAccount])(
  'settles saved invoices across accounts when reviewed under account %s',
  async (id) => {
    const first = recordPendingInvoice(empty(), invoice(firstInvoice), firstAccount);
    const open = recordPendingInvoice(first, invoice(secondInvoice), secondAccount);
    const before = postMovement(open, movementId, {
      kind: 'income',
      accountId: id,
      date: paymentDate,
      amountMinor: paymentAmount,
      note: customer,
    });

    before.movements[0].sources = [bank.source];

    const draft = await classifyImportReconciliation(before, {
      requestId: crypto.randomUUID(),
      groups: [{ account: { id }, rows: [payment], budgets: [] }],
    });

    expect(draft.rows[0]).toMatchObject({
      allowedChoices: ['settle', 'skip'],
      candidateIds: [],
      decision: { action: 'settle' },
    });

    await expect(
      validateImportReconciliation(before, {
        ...draft,
        rows: [{ ...draft.rows[0], decision: { action: 'link', targetId: movementId } }],
      }),
    ).rejects.toThrow('import_decision_invalid');

    const plan = await validateImportReconciliation(before, draft);
    const settled = await applyImportReconciliation(before, plan, [id]);

    expect(settled.movements).toEqual(before.movements);
    expect(settled.pendingCfdi).toEqual([
      { ...open.pendingCfdi![0], payments: [paymentEvidence('3000')] },
      { ...open.pendingCfdi![1], payments: [paymentEvidence('2000')] },
    ]);
  },
);

it('settles invoices planned in different accounts without offering a planned cash link', async () => {
  const ledger = empty();
  const draft = await classifyImportReconciliation(
    ledger,
    {
      requestId: crypto.randomUUID(),
      groups: [
        { account: { id: firstAccount }, rows: [payment, invoice(firstInvoice), bank], budgets: [] },
        { account: { id: secondAccount }, rows: [invoice(secondInvoice)], budgets: [] },
      ],
    },
    [{ position: { group: 1, row: 3 }, movementId }],
  );

  expect(draft.rows[0]).toMatchObject({ allowedChoices: ['settle', 'skip'], candidateIds: [] });
  expect(draft.rows[2].allowedChoices).toContain('post');

  const actions = ['settle', 'post', 'skip', 'post'] as const;
  const plan = await validateImportReconciliation(ledger, {
    ...draft,
    rows: draft.rows.map((entry, index) => ({ ...entry, decision: { action: actions[index] } })),
  });
  const settled = await applyImportReconciliation(ledger, plan, [firstAccount, secondAccount]);

  expect(settled.movements).toEqual([]);
  expect(settled.pendingCfdi).toMatchObject([
    { accountId: firstAccount, payments: [paymentEvidence('3000')] },
    { accountId: secondAccount, payments: [paymentEvidence('2000')] },
  ]);
});
