import type { z } from 'zod';

import { formatMoney, type Currency } from './accounts';
import {
  budgetPeriodContaining,
  calendarMonthIndex,
  localCalendarDate,
  previousBudgetPeriod,
  type BudgetPeriod,
} from './budget-period';
import { peakDebtPayment } from './debt-plans';
import { canonicalFinanceInput, safeTerminalText, sha256 } from './digest';
import { movementKind } from './household-movements';
import { ledgerAccount, type Ledger } from './ledger';
import {
  goalContributionInput,
  type goalContributionEstimate,
  type goalContributionLine,
  type goalContributionProposal,
  type savingsGoal,
} from './savings-goal-schema';
import { goalProgress, savingsCashFlow } from './savings-goals';

type ContributionInput = z.infer<typeof goalContributionInput>;
type ContributionEstimate = z.infer<typeof goalContributionEstimate>;
type ContributionProposal = z.infer<typeof goalContributionProposal>;

const min = (left: bigint, right: bigint) => (left < right ? left : right);
const nonnegative = (amount: bigint) => (amount > 0n ? amount : 0n);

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

  for (const entry of ledger.movements) {
    const { movement, voided } = entry;
    const kind = movementKind(entry);
    const account = accounts.get(movement.accountId);

    if (!account || voided || kind === 'transfer') {
      continue;
    }

    const month = months.find(({ start, end }) => start <= movement.date && movement.date <= end);

    if (month && kind === 'income') {
      month.income += BigInt(movement.amountMinor);
    } else if (month && account.profile?.kind !== 'debt') {
      month.cashSpending += BigInt(movement.amountMinor);
    }
  }

  const observed = months.findIndex(({ income, cashSpending }) => income > 0n || cashSpending > 0n);

  return observed < 0 ? [] : months.slice(observed);
}

type ContributionPlan = NonNullable<Ledger['goalContributionPlans']>[number];
type Goal = z.infer<typeof savingsGoal>;
type Schedule = ContributionEstimate['schedule'];

function scheduledInstallments(plan: ContributionPlan, goal: Goal) {
  if ('schedule' in plan) {
    return plan.schedule.flatMap(({ startMonth, months, installments }) => {
      const entry = installments.find(({ goalId }) => goalId === goal.id);

      return entry ? [{ start: calendarMonthIndex(startMonth), months, amount: BigInt(entry.monthlyMinor) }] : [];
    });
  }

  const allocation = plan.allocations.find(({ goalId }) => goalId === goal.id);

  if (!allocation || allocation.monthlyMinor === '0') {
    return [];
  }

  // Earlier approvals stored a fixed amount and capped the final installment.
  const start = Math.max(calendarMonthIndex(plan.startMonth), calendarMonthIndex(goal.startDate));
  const amount = BigInt(allocation.monthlyMinor);
  const target = BigInt(allocation.remainingTargetMinor);
  const months = Number(min(target / amount, BigInt(calendarMonthIndex('9999-12') + 1 - start)));
  const finalAmount = target - amount * BigInt(months);

  return [
    ...(months > 0 ? [{ start, months, amount }] : []),
    ...(finalAmount > 0n && finalAmount < amount ? [{ start: start + months, months: 1, amount: finalAmount }] : []),
  ];
}

function preservedFunding(
  ledger: Ledger,
  goal: Goal,
  revisions: ContributionPlan[],
  today: string,
  startMonth: string,
) {
  const firstMonth = calendarMonthIndex(today);
  const replacement = calendarMonthIndex(startMonth);
  const booked = new Map<number, bigint>();

  for (const { movement, voided } of ledger.movements) {
    if (
      !voided &&
      movement.kind === 'transfer' &&
      movement.goalId === goal.id &&
      movement.date >= goal.startDate &&
      movement.date < `${startMonth}-01`
    ) {
      const month = calendarMonthIndex(movement.date);

      booked.set(month, (booked.get(month) ?? 0n) + savingsCashFlow(movement, goal.accountId));
    }
  }

  let projected = 0n;

  for (const [index, revision] of revisions.entries()) {
    const next = revisions[index + 1];
    const through = next ? calendarMonthIndex(next.startMonth) : replacement;

    for (const installment of scheduledInstallments(revision, goal)) {
      const start = Math.max(firstMonth, installment.start);
      const end = Math.min(through, installment.start + installment.months);

      if (start >= end) {
        continue;
      }

      const recorded = [...booked].reduce(
        (sum, [month, amount]) =>
          month >= start && month < end ? sum + min(installment.amount, nonnegative(amount)) : sum,
        0n,
      );

      projected += installment.amount * BigInt(end - start) - recorded;
    }
  }

  return projected;
}

function contributionNeeds(ledger: Ledger, terms: ContributionInput, today: string, preserved: ContributionPlan[]) {
  const start = calendarMonthIndex(terms.startMonth);
  const beforeStart = previousBudgetPeriod(budgetPeriodContaining('monthly', `${terms.startMonth}-01`)).end;

  return (ledger.goals ?? [])
    .filter((goal) => goal.currency === terms.currency && !ledgerAccount(ledger, goal.accountId).archived)
    .flatMap((goal) => {
      const projected = preservedFunding(ledger, goal, preserved, today, terms.startMonth);
      const remaining = BigInt(goal.targetMinor) - BigInt(goalProgress(ledger, goal, beforeStart)) - projected;

      if (remaining <= 0n) {
        return [];
      }

      const firstDue = Math.max(start, calendarMonthIndex(goal.startDate));
      const targetMonthEnd = budgetPeriodContaining('monthly', goal.targetDate).end;
      const lastDue = calendarMonthIndex(goal.targetDate) - Number(goal.targetDate !== targetMonthEnd);
      const dueMonths = BigInt(Math.max(1, lastDue - firstDue + 1));

      return [
        {
          goalId: goal.id,
          goalName: goal.name,
          targetDate: goal.targetDate,
          firstDue,
          lastDue,
          projected,
          remaining,
          need: (remaining + dueMonths - 1n) / dueMonths,
        },
      ];
    })
    .sort((left, right) => left.targetDate.localeCompare(right.targetDate) || left.goalId.localeCompare(right.goalId));
}

function monthFromIndex(index: number): string {
  const year = Math.floor((index - 1) / 12);
  const month = index - year * 12;

  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

function buildContributionSchedule(goals: ReturnType<typeof contributionNeeds>, floor: bigint, startMonth: string) {
  const pending = goals.map((goal) => ({ ...goal, shortfall: goal.remaining }));
  const schedule: Schedule = [];
  const end = calendarMonthIndex('9999-12') + 1;
  let month = calendarMonthIndex(startMonth);

  while (floor > 0n && month < end) {
    const open = pending.filter(({ remaining }) => remaining > 0n);

    if (!open.length) {
      break;
    }

    const nextStart = open.reduce((next, { firstDue }) => (firstDue > month ? Math.min(next, firstDue) : next), end);
    const eligible = open.filter(({ firstDue }) => firstDue <= month);

    if (!eligible.length) {
      month = nextStart;
      continue;
    }

    let unallocated = floor;
    const allocations = eligible.map((goal) => {
      const amount = min(unallocated, min(goal.remaining, goal.need));

      unallocated -= amount;

      return { goal, amount };
    });

    for (const allocation of allocations) {
      const extra = min(unallocated, allocation.goal.remaining - allocation.amount);

      allocation.amount += extra;
      unallocated -= extra;
    }

    const funded = allocations.filter(({ amount }) => amount > 0n);
    // These amounts repeat until a goal becomes eligible or needs a smaller final installment.
    let months = nextStart - month;

    for (const { goal, amount } of funded) {
      months = Number(min(BigInt(months), goal.remaining / amount));
    }

    schedule.push({
      startMonth: monthFromIndex(month),
      months,
      installments: funded.map(({ goal, amount }) => ({ goalId: goal.goalId, monthlyMinor: amount.toString() })),
    });

    for (const { goal, amount } of funded) {
      const onTime = Math.max(0, Math.min(months, goal.lastDue - month + 1));

      goal.remaining -= amount * BigInt(months);
      goal.shortfall -= amount * BigInt(onTime);
    }

    month += months;
  }

  return {
    schedule,
    allocations: goals.map(({ goalId, goalName, targetDate, projected, remaining, need }, i) => ({
      goalId,
      goalName,
      targetDate,
      preservedInstallmentsMinor: projected.toString(),
      remainingTargetMinor: remaining.toString(),
      monthlyNeedMinor: need.toString(),
      targetDateShortfallMinor: pending[i].shortfall.toString(),
    })),
  };
}

async function assessContributions(ledger: Ledger, terms: ContributionInput, today: string) {
  const months = monthlyCashFlow(ledger, terms.currency, today);
  const totalIncome = months.reduce((sum, month) => sum + month.income, 0n);
  const totalCashSpending = months.reduce((sum, month) => sum + month.cashSpending, 0n);
  const averageSurplus = months.length ? (totalIncome - totalCashSpending) / BigInt(months.length) : 0n;
  const debts = (ledger.debtPlans ?? []).filter((plan) => plan.currency === terms.currency);
  const debtReserve = peakDebtPayment(debts, terms.startMonth);
  const residual = nonnegative(averageSurplus - debtReserve);
  const previous = (ledger.goalContributionPlans ?? [])
    .filter((plan) => plan.currency === terms.currency)
    .sort((left, right) => left.startMonth.localeCompare(right.startMonth));
  const preserved = previous.filter(({ startMonth }) => startMonth < terms.startMonth);
  const supersededStartMonths = previous
    .filter(({ startMonth }) => startMonth >= terms.startMonth)
    .map(({ startMonth }) => startMonth);
  const goals = contributionNeeds(ledger, terms, today, preserved);
  const maximum = min(
    residual,
    goals.reduce((sum, goal) => sum + goal.remaining, 0n),
  );
  const recommended = min(
    maximum,
    goals.reduce((sum, goal) => sum + goal.need, 0n),
  );
  const pausesContributions = terms.monthlyFloorMinor === '0' && previous.length > 0;
  let status: ContributionEstimate['status'] = 'ready';

  if (!pausesContributions) {
    if (totalIncome === 0n) {
      status = 'insufficient_history';
    } else if (residual === 0n) {
      status = 'zero_surplus';
    } else if (goals.length === 0) {
      status = 'no_goals';
    } else if (terms.monthlyFloorMinor === '0') {
      status = 'no_plan_to_pause';
    }
  }

  const requested = BigInt(terms.monthlyFloorMinor ?? recommended);
  const affordable = requested <= maximum;
  const floor = status === 'ready' && affordable ? requested : 0n;
  const { schedule, allocations } = buildContributionSchedule(goals, floor, terms.startMonth);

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
    pausesContributions,
    supersededStartMonths,
    schedule,
    allocations,
  };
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

  return {
    ...ledger,
    goalContributionPlans: [
      ...preserved,
      { currency: terms.currency, startMonth: terms.startMonth, schedule: current.estimate.schedule },
    ],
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
    no_plan_to_pause: ['There is no approved contribution plan to pause in this currency.'],
  };

  return [
    `Goal contributions · Starts ${terms.startMonth}`,
    observation
      ? `Observed ${observation.fromDate} to ${observation.throughDate} (${observation.months} month(s)) · Recorded income ${money(observation.incomeMinor)} · Cash spending ${money(observation.cashSpendingMinor)} · Average monthly surplus ${money(observation.averageSurplusMinor)}`
      : 'No qualifying cash-flow history in the last three completed months.',
    `Monthly debt reserve ${money(estimate.debtReserveMinor)} · Residual ${money(estimate.residualMinor)}`,
    `Recommended monthly floor ${money(estimate.recommendedFloorMinor)} · ${terms.monthlyFloorMinor === undefined ? 'Proposed' : 'Selected'} monthly floor ${money(estimate.monthlyFloorMinor)}`,
    ...statuses[estimate.status],
    ...(estimate.pausesContributions ? [`Pause scheduled contributions starting ${terms.startMonth}.`] : []),
    ...estimate.supersededStartMonths.map((month) => `Supersedes the approved revision effective ${month}.`),
    'Projected balances assume preserved installments before the start month are funded, including deposits already recorded for those months.',
    ...estimate.allocations.map(
      ({
        goalName,
        targetDate,
        preservedInstallmentsMinor,
        remainingTargetMinor,
        monthlyNeedMinor,
        targetDateShortfallMinor,
      }) =>
        `${safeTerminalText(goalName)} · Target date ${targetDate} · Preserved installments still to fund ${money(preservedInstallmentsMinor)} · Projected remaining at start ${money(remainingTargetMinor)} · Monthly need ${money(monthlyNeedMinor)} · Target-date shortfall ${money(targetDateShortfallMinor)}`,
    ),
    ...estimate.schedule.map(({ startMonth, months, installments }) => {
      const end = monthFromIndex(calendarMonthIndex(startMonth) + months - 1);
      const dates = startMonth === end ? startMonth : `${startMonth} to ${end}`;
      const amounts = installments.map(({ goalId, monthlyMinor }) => {
        const goal = estimate.allocations.find((entry) => entry.goalId === goalId);

        return `${safeTerminalText(goal?.goalName ?? goalId)} ${money(monthlyMinor)}`;
      });

      return `${dates} · Monthly contributions · ${amounts.join(' · ')}`;
    }),
    'Estimates assume no new borrowing. Cash spending excludes debt-account purchases. Contributions are due at month-end.',
  ];
}

function budgetedInstallments(
  ledger: Ledger,
  goal: Goal,
  revisions: ContributionPlan[],
  dueMonths: string[],
  today: string,
) {
  let planned = 0n;
  let debtReview = false;
  let suspended = false;
  let exhausted = false;
  const account = ledgerAccount(ledger, goal.accountId);

  for (const monthEnd of dueMonths) {
    const month = monthEnd.slice(0, 7);

    const plan = revisions.find((revision) => revision.currency === goal.currency && revision.startMonth <= month);

    if (!plan) {
      continue;
    }

    const installments = scheduledInstallments(plan, goal);
    const index = calendarMonthIndex(month);
    const due = installments.find(({ start, months }) => start <= index && index < start + months);

    if (!due) {
      exhausted ||= installments.length > 0 && installments.every(({ start, months }) => start + months <= index);
    } else if (account.archived && (account.archivedOn ?? today) <= monthEnd) {
      suspended = true;
    } else {
      planned += due.amount;
      debtReview ||= plan.reviewFromMonth !== undefined && plan.reviewFromMonth <= month;
    }
  }

  return { planned, debtReview, suspended, exhausted };
}

export function goalContributionsForPeriod(
  ledger: Ledger,
  period: BudgetPeriod,
  today = localCalendarDate(),
): z.infer<typeof goalContributionLine>[] {
  const dueMonths = [...new Set([period.start.slice(0, 7), period.end.slice(0, 7)])]
    .map((month) => budgetPeriodContaining('monthly', `${month}-01`).end)
    .filter((monthEnd) => period.start <= monthEnd && monthEnd <= period.end);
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
      const { planned, debtReview, suspended, exhausted } = budgetedInstallments(
        ledger,
        goal,
        revisions,
        dueMonths,
        today,
      );
      const progress = goalProgress(ledger, goal, period.end);
      const unfunded = exhausted ? nonnegative(BigInt(goal.targetMinor) - BigInt(progress)) : 0n;
      const deposited = deposits.get(goal.id) ?? 0n;

      return {
        goalId: goal.id,
        goalName: goal.name,
        currency: goal.currency,
        targetMinor: goal.targetMinor,
        plannedMinor: planned.toString(),
        depositedMinor: deposited.toString(),
        remainingMinor: nonnegative(planned - deposited).toString(),
        progressMinor: progress,
        needsReview: debtReview || suspended || unfunded > 0n,
        suspended,
        unfundedMinor: unfunded.toString(),
      };
    });
}
