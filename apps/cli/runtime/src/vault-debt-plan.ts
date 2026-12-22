import {
  applyChangePlan,
  changePlanDigest,
  ledgerSchema,
  listDebts,
  localCalendarDate,
  proposeDebtPlan,
  proposeDebtPlanCancellation,
  type ChangePlan,
  type Ledger,
} from '@nive/finance';
import { maxVaultPlaintextBytes } from '@visomi-stack/shared-db';

import { financeReply, type FinanceQuery } from './finance-protocol';

export function requireDebtPlanCapacity(ledger: Ledger): void {
  if (Buffer.byteLength(JSON.stringify(ledgerSchema.parse(ledger))) > maxVaultPlaintextBytes) {
    throw new Error('ledger_quota_exceeded');
  }
}

export async function previewDebtPlan(ledger: Ledger, plan: ChangePlan, today: string) {
  const digest = await changePlanDigest(plan);
  const applied = await applyChangePlan(ledger, plan, digest, () => crypto.randomUUID(), today);

  requireDebtPlanCapacity(applied.ledger);
}

export async function queryDebt(
  ledger: Ledger,
  query: Extract<FinanceQuery, { query: 'debts' | 'debt-plan' | 'debt-plan-cancellation' }>,
) {
  const today = localCalendarDate();

  if (query.query === 'debts') {
    const asOf = query.asOf ?? today;

    return financeReply.parse({ status: 'ok', data: { asOf, debts: listDebts(ledger, asOf, query.currency) } });
  }

  if (query.query === 'debt-plan-cancellation') {
    const { query: _kind, ...terms } = query;
    const cancellation = await proposeDebtPlanCancellation(ledger, terms, today);
    const plan: ChangePlan = {
      requestId: crypto.randomUUID(),
      operations: [{ kind: 'cancel_debt_plan', cancellation }],
    };

    await previewDebtPlan(ledger, plan, today);

    return financeReply.parse({ status: 'ok', data: { cancellation: terms, plan } });
  }

  const { query: _kind, ...debtTerms } = query;
  const { forecast, proposal } = await proposeDebtPlan(ledger, debtTerms, today);
  const plan: ChangePlan | null = proposal
    ? { requestId: crypto.randomUUID(), operations: [{ kind: 'approve_debt_plan', proposal }] }
    : null;

  if (plan) {
    await previewDebtPlan(ledger, plan, today);
  }

  return financeReply.parse({ status: 'ok', data: { debtTerms, forecast, plan } });
}
