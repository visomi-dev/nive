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

function review(ledger: Ledger, row: ImportRow) {
  const digest = row === pending ? 'a'.repeat(64) : 'b'.repeat(64);

  return classifyImportReconciliation(
    ledger,
    { requestId: crypto.randomUUID(), groups: [{ account: { id: accountId }, rows: [row], budgets: [] }] },
    [{ position: { group: 1, row: 1 }, file: { kind: 'file', digest, position: { row: 1 } } }],
  );
}

async function approve(ledger: Ledger, reviewed: ImportReconciliationPlan, decision: ImportReconciliationDecision) {
  const plan = await validateImportReconciliation(ledger, {
    ...reviewed,
    rows: reviewed.rows.map((row) => ({ ...row, decision })),
  });

  return applyImportReconciliation(ledger, plan, [accountId]);
}

it.each(['post', 'link'] as const)('handles a legacy CFDI %s receipt before and after voiding', async (outcome) => {
  const empty = addAccount(emptyLedger(), accountId, { name: 'Synthetic account', currency: 'MXN', openingMinor: '0' });
  const posted = postMovement(empty, movementId, {
    accountId,
    kind: 'income',
    date: '2026-10-12',
    amountMinor: '6247',
    note: 'Synthetic invoice',
  });
  const active = parseLedger({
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
