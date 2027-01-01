import {
  applyChangePlan,
  canonicalFinanceInput,
  changePlanDigest,
  changePlanListing,
  changePlanSummary,
  classifyFinanceChange,
  localCalendarDate,
  previousFinanceWrite,
  previousValuationMinor,
  sha256,
  type ChangePlan,
  type Ledger,
} from '@nive/finance';

import { financeReply, hasBalanceChange } from './finance-protocol';
import { previewDebtPlan, requireDebtPlanCapacity } from './vault-debt-plan';
import type { Approve } from './vault-protocol';

function pendingValuation(plan: ChangePlan, approval: string | Approve | undefined) {
  const [operation] = plan.operations;

  if (
    approval === undefined &&
    plan.operations.length === 1 &&
    operation.kind === 'record_valuation' &&
    operation.expectedPreviousMinor === undefined
  ) {
    return operation;
  }

  return undefined;
}

async function approveBalancePlan(
  approval: string | Approve | undefined,
  snapshot: { digest: string; revision: number; today: string; listing: string[] },
  signal: AbortSignal,
) {
  if (typeof approval !== 'function') {
    throw new Error('plan_changed');
  }

  // Approval covers the displayed snapshot. The receipt still identifies the original request.
  const reviewDigest = await sha256(canonicalFinanceInput(snapshot));
  const approved = await approval(reviewDigest, signal, undefined, snapshot.listing);

  signal.throwIfAborted();

  if (!approved) {
    return false;
  }

  if (approved !== reviewDigest || snapshot.today !== localCalendarDate()) {
    throw new Error('plan_changed');
  }

  return true;
}

export async function writeFinanceChange(
  { ledger, revision }: { ledger: Ledger; revision: number },
  plan: ChangePlan,
  {
    approval,
    requireApproval,
    newId,
    signal,
    write,
  }: {
    approval?: string | Approve;
    requireApproval: boolean;
    newId: () => string;
    signal: AbortSignal;
    write: (ledger: Ledger, revision: number) => Promise<void>;
  },
) {
  const digest = await changePlanDigest(plan);

  if (typeof approval === 'string' && digest !== approval) {
    throw new Error('plan_changed');
  }

  const valuation = pendingValuation(plan, approval);
  const previous = previousFinanceWrite(ledger, plan.requestId, digest, Boolean(valuation));

  if (previous) {
    return financeReply.parse({ status: 'applied', data: { results: previous } });
  }

  const today = localCalendarDate(new Date());
  const sensitive = classifyFinanceChange(ledger, plan.operations, today) === 'sensitive';
  const reviewBalance = hasBalanceChange(plan);
  const canApply = reviewBalance ? typeof approval === 'function' : typeof approval === 'string';
  const changesDebtPlan = plan.operations.some(
    ({ kind }) => kind === 'approve_debt_plan' || kind === 'cancel_debt_plan',
  );

  if ((sensitive || requireApproval) && !canApply) {
    if (changesDebtPlan) {
      await previewDebtPlan(ledger, plan, today);
    }

    return financeReply.parse({
      status: 'approval_required',
      summary: changePlanSummary(plan),
      ...((requireApproval || reviewBalance) && { plan }),
      ...(valuation && {
        plan: {
          requestId: plan.requestId,
          operations: [{ ...valuation, expectedPreviousMinor: previousValuationMinor(ledger, valuation.valuation) }],
        },
      }),
    });
  }

  const applied = await applyChangePlan(ledger, plan, digest, newId, today);

  if (changesDebtPlan) {
    requireDebtPlanCapacity(applied.ledger);
  }

  if (applied.balanceReviews) {
    const listing = changePlanListing(plan, applied.balanceReviews);
    const approved = await approveBalancePlan(approval, { digest, revision, today, listing }, signal);

    if (!approved) {
      return { status: 'declined' } as const;
    }
  }

  await write(applied.ledger, revision);

  return financeReply.parse({ status: 'applied', data: { results: applied.results } });
}
