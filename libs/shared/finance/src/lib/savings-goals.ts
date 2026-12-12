import { type z } from 'zod';

import { formatMoney, isSavingsDestination, type Currency } from './accounts';
import { budgetPeriodContaining, calendarMonthIndex, previousBudgetPeriod, type BudgetPeriod } from './budget-period';
import { peakDebtPayment } from './debt-plans';
import { canonicalFinanceInput, safeTerminalText, sha256 } from './digest';
import { ledgerAccount, requireActiveAccount, type Ledger, type MovementInput } from './ledger';
import {
  accountValuation,
  goalContributionInput,
  savingsGoal,
  type goalContributionEstimate,
  type goalContributionLine,
  type goalContributionProposal,
  type savingsGoalInput,
} from './savings-goal-schema';

type ContributionInput = z.infer<typeof goalContributionInput>;
type ContributionEstimate = z.infer<typeof goalContributionEstimate>;
type ContributionProposal = z.infer<typeof goalContributionProposal>;

const min = (left: bigint, right: bigint) => (left < right ? left : right);
const nonnegative = (amount: bigint) => (amount > 0n ? amount : 0n);

function requireSavingsAccount(ledger: Ledger, id: string) {
  const account = ledgerAccount(ledger, id);

  requireActiveAccount(account);

  if (!isSavingsDestination(account.profile)) {
    throw new Error('savings_account_required');
  }

  return account;
}

export function recordValuation(ledger: Ledger, input: z.infer<typeof accountValuation>): Ledger {
  const valuation = accountValuation.parse(input);

  requireSavingsAccount(ledger, valuation.accountId);

  const valuations = (ledger.valuations ?? []).filter(
    (entry) => entry.accountId !== valuation.accountId || entry.date !== valuation.date,
  );

  return { ...ledger, valuations: [...valuations, valuation] };
}

export function addSavingsGoal(ledger: Ledger, id: string, input: z.infer<typeof savingsGoalInput>): Ledger {
  const goal = savingsGoal.parse({ ...input, id });
  const account = requireSavingsAccount(ledger, goal.accountId);

  if (goal.currency !== account.currency) {
    throw new Error('goal_currency_mismatch');
  }

  if (goal.targetDate < goal.startDate) {
    throw new Error('goal_date_invalid');
  }

  if (ledger.goals?.some((entry) => entry.id === id)) {
    throw new Error('goal_duplicate');
  }

  return { ...ledger, goals: [...(ledger.goals ?? []), goal] };
}

function cashFlow(movement: MovementInput, accountId: string): bigint {
  if (movement.accountId === accountId) {
    const amount = BigInt(movement.amountMinor);

    return movement.kind === 'income' ? amount : -amount;
  }

  if (movement.kind === 'transfer' && movement.destinationId === accountId) {
    return BigInt(movement.amountMinor);
  }

  return 0n;
}

export function goalProgress(ledger: Ledger, goal: z.infer<typeof savingsGoal>, asOf?: string): string {
  let progress = 0n;

  for (const { movement, voided } of ledger.movements) {
    if (
      !voided &&
      movement.kind === 'transfer' &&
      movement.goalId === goal.id &&
      movement.date >= goal.startDate &&
      (asOf === undefined || movement.date <= asOf)
    ) {
      progress += cashFlow(movement, goal.accountId);
    }
  }

  return progress.toString();
}

export function accountSavings(ledger: Ledger, accountId: string, asOf?: string) {
  const valuations = (ledger.valuations ?? [])
    .filter((value) => value.accountId === accountId && (asOf === undefined || value.date <= asOf))
    .sort((left, right) => left.date.localeCompare(right.date));
  const previous = valuations.at(-2);
  const latest = valuations.at(-1);
  let latestReturn = null;

  if (previous && latest) {
    let flows = 0n;

    // Observations close the day, so the opening date's cash flows are already in its value.
    for (const { movement, voided } of ledger.movements) {
      if (!voided && movement.date > previous.date && movement.date <= latest.date) {
        flows += cashFlow(movement, accountId);
      }
    }

    latestReturn = {
      fromDate: previous.date,
      throughDate: latest.date,
      netCashFlowMinor: flows.toString(),
      returnMinor: (BigInt(latest.valueMinor) - BigInt(previous.valueMinor) - flows).toString(),
    };
  }

  const goals = (ledger.goals ?? [])
    .filter((goal) => goal.accountId === accountId)
    .map((goal) => ({ ...goal, progressMinor: goalProgress(ledger, goal, asOf) }));

  return { valuations, latestReturn, goals };
}

export function listGoals(ledger: Ledger, asOf: string, currency?: Currency) {
  return (ledger.goals ?? [])
    .filter((goal) => currency === undefined || goal.currency === currency)
    .map((goal) => ({
      ...goal,
      archived: ledgerAccount(ledger, goal.accountId).archived ?? false,
      progressMinor: goalProgress(ledger, goal, asOf),
    }));
}

function monthlyCashFlow(ledger: Ledger, currency: Currency, today: string) {
  const accounts = new Map(ledger.accounts.filter((account) => account.currency === currency).map((a) => [a.id, a]));
  const last = previousBudgetPeriod(budgetPeriodContaining('monthly', today));
  const middle = previousBudgetPeriod(last);
  const first = previousBudgetPeriod(middle);
  const months = [first, middle, last].map(({ start, end }) => ({
    start,
    end,
    income: 0n,
    cashSpending: 0n,
  }));

  for (const { movement, voided } of ledger.movements) {
    const account = accounts.get(movement.accountId);

    if (!account || voided || movement.kind === 'transfer') {
      continue;
    }

    const month = months.find(({ start, end }) => start <= movement.date && movement.date <= end);

    if (month && movement.kind === 'income') {
      month.income += BigInt(movement.amountMinor);
    } else if (month && account.profile?.kind !== 'debt') {
      month.cashSpending += BigInt(movement.amountMinor);
    }
  }

  const observed = months.findIndex(({ income, cashSpending }) => income > 0n || cashSpending > 0n);

  return observed < 0 ? [] : months.slice(observed);
}

function contributionStart(startMonth: string, startDate: string): string {
  return startMonth < startDate.slice(0, 7) ? startDate.slice(0, 7) : startMonth;
}

function contributionNeeds(ledger: Ledger, terms: ContributionInput, today: string) {
  return listGoals(ledger, today, terms.currency)
    .flatMap(({ archived, id, name, startDate, targetDate, targetMinor, progressMinor }) => {
      const remaining = BigInt(targetMinor) - BigInt(progressMinor);

      if (archived || remaining <= 0n) {
        return [];
      }

      const firstDue = contributionStart(terms.startMonth, startDate);
      const targetMonthEnd = budgetPeriodContaining('monthly', targetDate).end;
      const lastDueAdjustment = targetDate === targetMonthEnd ? 1 : 0;
      const dueMonths = BigInt(
        Math.max(0, calendarMonthIndex(targetDate) - calendarMonthIndex(firstDue) + lastDueAdjustment),
      );
      const divisor = dueMonths || 1n;

      return [
        {
          goalId: id,
          goalName: name,
          targetDate,
          remaining,
          dueMonths,
          need: (remaining + divisor - 1n) / divisor,
        },
      ];
    })
    .sort((left, right) => left.targetDate.localeCompare(right.targetDate) || left.goalId.localeCompare(right.goalId));
}

async function assessContributions(ledger: Ledger, terms: ContributionInput, today: string) {
  const months = monthlyCashFlow(ledger, terms.currency, today);
  const totalIncome = months.reduce((sum, month) => sum + month.income, 0n);
  const totalCashSpending = months.reduce((sum, month) => sum + month.cashSpending, 0n);
  const averageSurplus = months.length ? (totalIncome - totalCashSpending) / BigInt(months.length) : 0n;
  const debts = (ledger.debtPlans ?? []).filter((plan) => plan.currency === terms.currency);
  const debtReserve = peakDebtPayment(debts, terms.startMonth);
  const residual = nonnegative(averageSurplus - debtReserve);
  const goals = contributionNeeds(ledger, terms, today);
  const maximum = min(
    residual,
    goals.reduce((sum, goal) => sum + goal.remaining, 0n),
  );
  const recommended = min(
    maximum,
    goals.reduce((sum, goal) => sum + goal.need, 0n),
  );
  let status: ContributionEstimate['status'] = 'ready';

  if (totalIncome === 0n) {
    status = 'insufficient_history';
  } else if (residual === 0n) {
    status = 'zero_surplus';
  } else if (goals.length === 0) {
    status = 'no_goals';
  }

  const requested = BigInt(terms.monthlyFloorMinor ?? recommended);
  const affordable = requested <= maximum;
  const floor = status === 'ready' && affordable ? requested : 0n;
  let unallocated = floor;
  const allocations = goals.map((goal) => {
    const monthly = min(unallocated, goal.need);

    unallocated -= monthly;

    return { ...goal, monthly };
  });

  for (const allocation of allocations) {
    const extra = min(unallocated, allocation.remaining - allocation.monthly);

    allocation.monthly += extra;
    unallocated -= extra;
  }

  const estimate: ContributionEstimate = {
    status,
    observation: months.length
      ? {
          fromDate: months[0].start,
          throughDate: months.at(-1)!.end,
          months: months.length,
          incomeMinor: totalIncome.toString(),
          cashSpendingMinor: totalCashSpending.toString(),
          averageSurplusMinor: averageSurplus.toString(),
        }
      : null,
    assumesNoNewBorrowing: true,
    debtReserveMinor: debtReserve.toString(),
    residualMinor: residual.toString(),
    recommendedFloorMinor: recommended.toString(),
    monthlyFloorMinor: floor.toString(),
    allocations: allocations.map(({ remaining, dueMonths, need, monthly, ...goal }) => ({
      ...goal,
      remainingTargetMinor: remaining.toString(),
      monthlyNeedMinor: need.toString(),
      monthlyMinor: monthly.toString(),
      targetDateShortfallMinor: nonnegative(remaining - monthly * dueMonths).toString(),
    })),
  };
  const previous = (ledger.goalContributionPlans ?? []).filter((plan) => plan.currency === terms.currency);
  const inputsDigest = await sha256(
    canonicalFinanceInput({
      months: months.map(({ start, income, cashSpending }) => [start, income.toString(), cashSpending.toString()]),
      debts,
      previous,
    }),
  );

  return { estimate, affordable, proposal: { terms, estimate, inputsDigest } };
}

export async function proposeGoalContributions(ledger: Ledger, input: ContributionInput, today: string) {
  const terms = goalContributionInput.parse(input);

  if (terms.startMonth <= today.slice(0, 7)) {
    throw new Error('goal_contribution_start');
  }

  const { estimate, affordable, proposal } = await assessContributions(ledger, terms, today);

  if (estimate.status === 'ready' && !affordable) {
    throw new Error('goal_contribution_unaffordable');
  }

  return { estimate, proposal: estimate.status === 'ready' ? proposal : null };
}

export async function applyGoalContributions(
  ledger: Ledger,
  proposal: ContributionProposal,
  today: string,
): Promise<Ledger> {
  const { terms } = proposal;

  if (terms.startMonth <= today.slice(0, 7)) {
    throw new Error('goal_contribution_stale');
  }

  const current = await assessContributions(ledger, terms, today);

  if (
    current.estimate.status !== 'ready' ||
    !current.affordable ||
    canonicalFinanceInput(current.proposal) !== canonicalFinanceInput(proposal)
  ) {
    throw new Error('goal_contribution_stale');
  }

  const preserved = (ledger.goalContributionPlans ?? []).filter(
    (plan) => plan.currency !== terms.currency || plan.startMonth < terms.startMonth,
  );
  const allocations = current.estimate.allocations
    .filter(({ monthlyMinor }) => monthlyMinor !== '0')
    .map(({ goalId, monthlyMinor, remainingTargetMinor }) => ({ goalId, monthlyMinor, remainingTargetMinor }));

  return {
    ...ledger,
    goalContributionPlans: [...preserved, { currency: terms.currency, startMonth: terms.startMonth, allocations }],
  };
}

export function goalContributionReview(terms: ContributionInput, estimate: ContributionEstimate): string[] {
  const money = (amount: string) => `${terms.currency} ${formatMoney(amount, terms.currency)}`;
  const { observation } = estimate;
  const statuses = {
    ready: [],
    insufficient_history: ['Insufficient history. Record same-currency income in a completed calendar month.'],
    zero_surplus: ['No monthly surplus remains after cash spending and the debt reserve.'],
    no_goals: ['No active goals in this currency need funding.'],
  };

  return [
    `Goal contributions · Starts ${terms.startMonth}`,
    observation
      ? `Observed ${observation.fromDate} to ${observation.throughDate} (${observation.months} month(s)) · Recorded income ${money(observation.incomeMinor)} · Cash spending ${money(observation.cashSpendingMinor)} · Average monthly surplus ${money(observation.averageSurplusMinor)}`
      : 'No qualifying cash-flow history in the last three completed months.',
    `Monthly debt reserve ${money(estimate.debtReserveMinor)} · Residual ${money(estimate.residualMinor)}`,
    `Recommended monthly floor ${money(estimate.recommendedFloorMinor)} · ${terms.monthlyFloorMinor === undefined ? 'Proposed' : 'Selected'} monthly floor ${money(estimate.monthlyFloorMinor)}`,
    ...statuses[estimate.status],
    ...estimate.allocations.map(
      ({ goalName, targetDate, monthlyMinor, monthlyNeedMinor, targetDateShortfallMinor }) =>
        `${safeTerminalText(goalName)} · Target date ${targetDate} · Monthly need ${money(monthlyNeedMinor)} · Monthly contribution ${money(monthlyMinor)} · Target-date shortfall ${money(targetDateShortfallMinor)}`,
    ),
    'Estimates assume no new borrowing. Cash spending excludes debt-account purchases. Contributions are due at month-end.',
  ];
}

export function goalContributionsForPeriod(
  ledger: Ledger,
  period: BudgetPeriod,
): z.infer<typeof goalContributionLine>[] {
  const months = [...new Set([period.start.slice(0, 7), period.end.slice(0, 7)])];
  const deposits = new Map<string, bigint>();

  for (const { movement, voided } of ledger.movements) {
    if (
      !voided &&
      movement.kind === 'transfer' &&
      movement.goalId &&
      period.start <= movement.date &&
      movement.date <= period.end
    ) {
      const goal = ledger.goals?.find(({ id }) => id === movement.goalId);

      if (movement.destinationId === goal?.accountId && movement.date >= goal.startDate) {
        deposits.set(goal.id, (deposits.get(goal.id) ?? 0n) + BigInt(movement.amountMinor));
      }
    }
  }

  const revisions = [...(ledger.goalContributionPlans ?? [])].sort((left, right) =>
    right.startMonth.localeCompare(left.startMonth),
  );

  return (ledger.goals ?? [])
    .filter(({ startDate }) => startDate <= period.end)
    .map((goal) => {
      let planned = 0n;
      let needsReview = false;

      for (const month of months) {
        const plan = revisions.find((revision) => revision.currency === goal.currency && revision.startMonth <= month);
        const allocation = plan?.allocations.find(({ goalId }) => goalId === goal.id);

        if (!plan || !allocation) {
          continue;
        }

        const elapsed =
          calendarMonthIndex(month) - calendarMonthIndex(contributionStart(plan.startMonth, goal.startDate));

        if (elapsed < 0) {
          continue;
        }

        const monthly = BigInt(allocation.monthlyMinor);
        const due = min(monthly, nonnegative(BigInt(allocation.remainingTargetMinor) - monthly * BigInt(elapsed)));
        const monthEnd = budgetPeriodContaining('monthly', `${month}-01`).end;

        if (period.start <= monthEnd && monthEnd <= period.end) {
          planned += due;
        }

        needsReview ||= due > 0n && plan.reviewFromMonth !== undefined && plan.reviewFromMonth <= month;
      }

      const deposited = deposits.get(goal.id) ?? 0n;

      return {
        goalId: goal.id,
        goalName: goal.name,
        currency: goal.currency,
        targetMinor: goal.targetMinor,
        plannedMinor: planned.toString(),
        depositedMinor: deposited.toString(),
        remainingMinor: nonnegative(planned - deposited).toString(),
        progressMinor: goalProgress(ledger, goal, period.end),
        needsReview,
      };
    });
}
