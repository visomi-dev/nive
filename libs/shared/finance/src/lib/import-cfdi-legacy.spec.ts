import { recordPendingInvoice } from './import-cfdi-settlement';
import { applyImportReconciliation } from './import-reconciliation-apply';
import {
  classifyImportReconciliation,
  validateImportReconciliation,
  type ImportReconciliationDecision,
  type ImportReconciliationPlan,
} from './import-reconciliation';
import type { ImportRow } from './imports';
import { addAccount, emptyLedger, parseLedger, postMovement, voidMovement, type Ledger } from './ledger';

const invoiceId = '10000000-0000-4000-8000-000000000001';
const paymentId = '10000000-0000-4000-8000-000000000002';
const accountId = '10000000-0000-4000-8000-000000000003';
const movementId = '10000000-0000-4000-8000-000000000004';

const pending: ImportRow = {
  kind: 'income',
  date: '2026-10-12',
  amountMinor: '6247',
  currency: 'MXN',
  note: 'Synthetic invoice',
  category: null,
  needsReview: false,
  source: { format: 'cfdi', reference: invoiceId },
  cfdi: { type: 'pending' },
};
const paid: ImportRow = {
  ...pending,
  kind: null,
  date: '2026-11-10',
  source: { format: 'cfdi', reference: paymentId, row: 1 },
  cfdi: { type: 'payment', allocations: [{ invoice: invoiceId, currency: 'MXN', amountMinor: '6247' }] },
};

function review(ledger: Ledger, row: ImportRow, withFile = true) {
  const digest = row === pending ? 'a'.repeat(64) : 'b'.repeat(64);

  return classifyImportReconciliation(
    ledger,
    { requestId: crypto.randomUUID(), groups: [{ account: { id: accountId }, rows: [row], budgets: [] }] },
    withFile ? [{ position: { group: 1, row: 1 }, file: { kind: 'file', digest, position: { row: 1 } } }] : [],
  );
}

async function approve(ledger: Ledger, reviewed: ImportReconciliationPlan, decision: ImportReconciliationDecision) {
  const plan = await validateImportReconciliation(ledger, {
    ...reviewed,
    rows: reviewed.rows.map((row) => ({ ...row, decision })),
  });

  return applyImportReconciliation(ledger, plan, [accountId]);
}

function legacyLedger(outcome: 'post' | 'link') {
  const empty = addAccount(emptyLedger(), accountId, { name: 'Synthetic account', currency: 'MXN', openingMinor: '0' });
  const posted = postMovement(empty, movementId, {
    accountId,
    kind: 'income',
    date: '2026-10-12',
    amountMinor: '6247',
    note: 'Synthetic invoice',
  });

  return parseLedger({
    ...posted,
    movements: [{ ...posted.movements[0], sources: [pending.source] }],
    imports: [
      {
        id: crypto.randomUUID(),
        digest: 'c'.repeat(64),
        rowOutcomes: [
          { sourceIdentity: { kind: 'file', digest: 'a'.repeat(64), position: { row: 1 } }, outcome, movementId },
        ],
      },
    ],
  });
}

it.each(['post', 'link'] as const)('handles a legacy CFDI %s receipt before and after voiding', async (outcome) => {
  const active = legacyLedger(outcome);
  const activeReview = await review(active, paid);

  expect(activeReview.rows[0]).toMatchObject({
    reason: 'cfdi_invoice_posted',
    allowedChoices: ['skip'],
    candidateIds: [],
  });
  const skipped = await approve(active, activeReview, { action: 'skip' });

  expect(skipped.movements).toEqual(active.movements);
  expect(skipped.pendingCfdi).toBeUndefined();
  expect(skipped.imports.at(-1)?.rowOutcomes).toMatchObject([{ outcome: 'deferred' }]);

  const voided = voidMovement(skipped, movementId);
  const reopened = await review(voided, pending);

  expect(reopened.rows[0]).toMatchObject({ reason: 'cfdi_pending', allowedChoices: ['post', 'skip'] });
  const registered = await approve(voided, reopened, { action: 'post' });
  const replay = await review(registered, pending);

  expect(replay.rows[0].recordedOutcome?.outcome).toBe('pending');
  const paymentReview = await review(registered, paid);
  const settled = await approve(registered, paymentReview, { action: 'settle' });

  expect(settled.pendingCfdi).toMatchObject([
    { uuid: invoiceId, payments: [{ uuid: paymentId, amountMinor: '6247' }] },
  ]);
  expect(settled.movements).toEqual(voided.movements);
});

const newInvoiceId = '10000000-0000-4000-8000-000000000005';
const newInvoice: ImportRow = { ...pending, source: { format: 'cfdi', reference: newInvoiceId } };
const bankReference = 'SYNTHETIC-PAGO';
const mixedPayment: ImportRow = {
  ...paid,
  cfdi: {
    type: 'payment',
    counterparty: { rfc: 'QQQ010101Q90' },
    operationReference: bankReference,
    allocations: [
      { invoice: invoiceId, currency: 'MXN', amountMinor: '4997' },
      { invoice: newInvoiceId, currency: 'MXN', amountMinor: '1250' },
    ],
  },
};

function addBankMovement(ledger: Ledger, amountMinor: string, reference?: string) {
  const next = postMovement(ledger, crypto.randomUUID(), {
    accountId,
    kind: 'income',
    date: paid.date!,
    amountMinor,
    note: 'QQQ010101Q90',
  });

  next.movements.at(-1)!.sources = [{ format: 'csv', reference }];

  return next;
}

it.each([
  ['exact', [bankReference]],
  ['confirm', [undefined]],
  ['ambiguous', [bankReference, bankReference]],
  ['over the candidate limit', Array.from({ length: 11 }, () => bankReference)],
  ['whole payment only', []],
] as const)('settles only the pending allocation with a %s bank match', async (match, references) => {
  const pendingLedger = recordPendingInvoice(legacyLedger('post'), newInvoice, accountId);
  const wholePayment = addBankMovement(pendingLedger, paid.amountMinor!, bankReference);
  const ledger = references.reduce<Ledger>((next, reference) => addBankMovement(next, '1250', reference), wholePayment);
  const draft = await review(ledger, mixedPayment);
  const targetId = ledger.movements.at(-1)!.id;
  const link = { action: 'link', targetId } as const;
  const settle = { action: 'settle' } as const;
  const canLink = references.length === 1;

  expect(draft.rows[0]).toMatchObject({
    allowedChoices: canLink ? ['settle', 'skip', 'link'] : ['settle', 'skip'],
    candidateIds: canLink ? [targetId] : [],
    settlementAmountMinor: '1250',
  });
  const decisions = {
    exact: link,
    confirm: undefined,
    ambiguous: settle,
    'over the candidate limit': settle,
    'whole payment only': settle,
  };

  expect(draft.rows[0].decision).toEqual(decisions[match]);

  const saved = await approve(ledger, draft, canLink ? link : settle);

  expect(saved.movements).toEqual(ledger.movements);
  expect(saved.pendingCfdi).toEqual([
    {
      ...ledger.pendingCfdi![0],
      payments: [
        { uuid: paymentId, row: 1, date: paid.date, amountMinor: '1250', ...(canLink && { movementId: targetId }) },
      ],
    },
  ]);
  const replay = await review(saved, mixedPayment);

  expect(replay.rows[0].recordedOutcome?.outcome).toBe(canLink ? 'link' : 'settled');
});

it.each(['same file', 'fresh batch'] as const)(
  'settles a newly pending legacy allocation from the %s',
  async (source) => {
    const ledger = addBankMovement(
      recordPendingInvoice(legacyLedger('post'), newInvoice, accountId),
      '1250',
      bankReference,
    );
    const first = await review(ledger, mixedPayment);
    const saved = await approve(ledger, first, { action: 'link', targetId: ledger.movements.at(-1)!.id });
    const voided = voidMovement(saved, movementId);
    const registration = await review(voided, pending);
    const registered = await approve(voided, registration, { action: 'post' });
    const before = addBankMovement(registered, '4997', bankReference);
    const fresh = { ...mixedPayment, note: 'Synthetic complement from a new batch' };
    const sameFile = source === 'same file';
    const retry = await review(before, sameFile ? mixedPayment : fresh, sameFile);
    const targetId = before.movements.at(-1)!.id;
    const link = { action: 'link', targetId } as const;

    expect(retry.rows[0]).toMatchObject({
      reason: 'cfdi_payment_exact',
      decision: link,
      settlementAmountMinor: '4997',
    });
    const settled = await approve(before, retry, link);

    expect(settled.pendingCfdi).toEqual([
      saved.pendingCfdi![0],
      {
        ...before.pendingCfdi![1],
        payments: [{ uuid: paymentId, row: 1, date: paid.date, amountMinor: '4997', movementId: targetId }],
      },
    ]);
    expect(settled.movements).toEqual(before.movements);
    const replay = await review(settled, mixedPayment);

    expect(replay.rows[0].reason).toBe('replay');
    const duplicate = await classifyImportReconciliation(settled, {
      requestId: crypto.randomUUID(),
      groups: [{ account: { id: accountId }, rows: [{ ...fresh, note: 'Another synthetic extraction' }], budgets: [] }],
    });

    expect(duplicate.rows[0]).toMatchObject({ reason: 'recorded_cfdi_reference', allowedChoices: ['skip'] });
  },
);

it('offers no partial link when two payments match the same bank movement', async () => {
  const pendingLedger = recordPendingInvoice(legacyLedger('post'), newInvoice, accountId);
  const ledger = addBankMovement(pendingLedger, '1250', bankReference);
  const otherPayment = { ...mixedPayment, source: { ...mixedPayment.source, reference: crypto.randomUUID() } };
  const draft = await classifyImportReconciliation(ledger, {
    requestId: crypto.randomUUID(),
    groups: [{ account: { id: accountId }, rows: [mixedPayment, otherPayment], budgets: [] }],
  });

  expect(draft.rows).toMatchObject([
    { allowedChoices: ['settle', 'skip'], candidateIds: [], decision: { action: 'settle' } },
    { allowedChoices: ['settle', 'skip'], candidateIds: [], decision: { action: 'settle' } },
  ]);
});

it('offers only the planned bank row for the settled portion when the invoice is in the same batch', async () => {
  const ledger = legacyLedger('link');
  const whole: ImportRow = {
    ...paid,
    kind: 'income',
    note: 'QQQ010101Q90',
    source: { format: 'csv', reference: bankReference },
    cfdi: undefined,
  };
  const part = { ...whole, amountMinor: '1250', source: { format: 'csv' as const } };
  const [wholeId, partId] = [crypto.randomUUID(), crypto.randomUUID()];
  const draft = await classifyImportReconciliation(
    ledger,
    {
      requestId: crypto.randomUUID(),
      groups: [{ account: { id: accountId }, rows: [mixedPayment, newInvoice, whole, part], budgets: [] }],
    },
    [
      { position: { group: 1, row: 3 }, movementId: wholeId },
      { position: { group: 1, row: 4 }, movementId: partId },
    ],
  );

  expect(draft.rows[0]).toMatchObject({
    reason: 'cfdi_payment_proposals',
    candidateIds: [partId],
    decision: undefined,
  });

  const decisions: ImportReconciliationDecision[] = [
    { action: 'link', targetId: partId },
    { action: 'post' },
    { action: 'skip' },
    { action: 'post' },
  ];
  const plan = await validateImportReconciliation(ledger, {
    ...draft,
    rows: draft.rows.map((row, index) => ({ ...row, decision: decisions[index] })),
  });
  const saved = await applyImportReconciliation(ledger, plan, [accountId]);

  expect(saved.movements.map(({ id }) => id)).toEqual([movementId, partId]);
  expect(saved.pendingCfdi).toMatchObject([
    { uuid: newInvoiceId, payments: [{ uuid: paymentId, amountMinor: '1250', movementId: partId }] },
  ]);
});

it('retries a payment skipped by the old browser importer after registering its invoice', async () => {
  const ledger = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic account',
    currency: 'MXN',
    openingMinor: '0',
  });
  const skipped = parseLedger({
    ...ledger,
    imports: [
      {
        id: crypto.randomUUID(),
        digest: 'c'.repeat(64),
        rowOutcomes: [
          { sourceIdentity: { kind: 'file', digest: 'b'.repeat(64), position: { row: 1 } }, outcome: 'skip' },
        ],
      },
    ],
  });

  const unmatched = await review(skipped, paid);

  expect(unmatched.rows[0].reason).toBe('cfdi_payment_unmatched');

  const registered = recordPendingInvoice(skipped, pending, accountId);
  const draft = await review(registered, paid);
  const saved = await approve(registered, draft, { action: 'settle' });
  const replay = await review(saved, paid);

  expect(saved.pendingCfdi?.[0].payments).toMatchObject([{ uuid: paymentId, amountMinor: '6247' }]);
  expect(replay.rows[0].recordedOutcome?.outcome).toBe('settled');
});
