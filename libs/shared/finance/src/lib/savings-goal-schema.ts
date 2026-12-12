import { z } from 'zod';

import { currency, ledgerLabel, positiveMinor, signedMinor } from './accounts';

export const accountValuation = z.strictObject({
  accountId: z.uuid(),
  date: z.iso.date(),
  valueMinor: signedMinor,
});

export const savingsGoalInput = z.strictObject({
  name: ledgerLabel,
  targetMinor: positiveMinor,
  targetDate: z.iso.date(),
  accountId: z.uuid(),
  currency,
  startDate: z.iso.date(),
});

export const savingsGoal = savingsGoalInput.extend({ id: z.uuid() });
export const savingsWriteReferences = [
  z.strictObject({ goalId: z.uuid() }),
  z.strictObject({ goalContributionCurrency: currency }),
] as const;

const calculatedMinor = z.string().regex(/^(0|-?[1-9][0-9]{0,22})$/);
const nonnegativeMinor = z.string().regex(/^(0|[1-9][0-9]{0,22})$/);
const month = z.string().regex(/^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/);

export const savingsGoalListing = savingsGoal.extend({ progressMinor: calculatedMinor, archived: z.boolean() });

export const goalContributionInput = z.strictObject({
  currency,
  startMonth: month,
  monthlyFloorMinor: nonnegativeMinor.optional(),
});

const contributionRevision = goalContributionInput.pick({ currency: true, startMonth: true }).extend({
  reviewFromMonth: month.optional(),
});
const contributionSchedule = z.array(
  z.strictObject({
    startMonth: month,
    months: z.number().int().positive().max(120000),
    installments: z.array(z.strictObject({ goalId: z.uuid(), monthlyMinor: nonnegativeMinor })),
  }),
);

export const goalContributionPlan = z.union([
  contributionRevision.extend({ schedule: contributionSchedule }),
  contributionRevision.extend({
    allocations: z.array(
      z.strictObject({ goalId: z.uuid(), monthlyMinor: nonnegativeMinor, remainingTargetMinor: nonnegativeMinor }),
    ),
  }),
]);

export const goalContributionEstimate = z.strictObject({
  status: z.enum(['ready', 'insufficient_history', 'zero_surplus', 'no_goals', 'no_plan_to_pause']),
  observation: z
    .strictObject({
      fromDate: z.iso.date(),
      throughDate: z.iso.date(),
      months: z.number().int().min(1).max(3),
      incomeMinor: nonnegativeMinor,
      cashSpendingMinor: nonnegativeMinor,
      averageSurplusMinor: calculatedMinor,
    })
    .nullable(),
  assumesNoNewBorrowing: z.literal(true),
  debtReserveMinor: nonnegativeMinor,
  residualMinor: nonnegativeMinor,
  recommendedFloorMinor: nonnegativeMinor,
  monthlyFloorMinor: nonnegativeMinor,
  pausesContributions: z.boolean(),
  supersededStartMonths: z.array(month),
  schedule: contributionSchedule,
  allocations: z.array(
    z.strictObject({
      goalId: z.uuid(),
      goalName: ledgerLabel,
      targetDate: z.iso.date(),
      preservedInstallmentsMinor: nonnegativeMinor,
      remainingTargetMinor: nonnegativeMinor,
      monthlyNeedMinor: nonnegativeMinor,
      targetDateShortfallMinor: nonnegativeMinor,
    }),
  ),
});

export const goalContributionProposal = z.strictObject({
  terms: goalContributionInput,
  estimate: goalContributionEstimate,
  inputsDigest: z.hash('sha256'),
});

export const goalContributionLine = z.strictObject({
  goalId: z.uuid(),
  goalName: ledgerLabel,
  currency,
  targetMinor: positiveMinor,
  plannedMinor: nonnegativeMinor,
  depositedMinor: nonnegativeMinor,
  remainingMinor: nonnegativeMinor,
  progressMinor: calculatedMinor,
  needsReview: z.boolean(),
  suspended: z.boolean(),
  unfundedMinor: nonnegativeMinor,
});

export const accountSavingsView = z.strictObject({
  valuations: z.array(accountValuation),
  latestReturn: z
    .strictObject({
      fromDate: z.iso.date(),
      throughDate: z.iso.date(),
      netCashFlowMinor: calculatedMinor,
      returnMinor: calculatedMinor,
    })
    .nullable(),
  goals: z.array(savingsGoal.extend({ progressMinor: calculatedMinor })),
});
