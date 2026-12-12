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

export const goalContributionPlan = goalContributionInput.pick({ currency: true, startMonth: true }).extend({
  allocations: z.array(
    z.strictObject({
      goalId: z.uuid(),
      monthlyMinor: nonnegativeMinor,
      remainingTargetMinor: nonnegativeMinor,
    }),
  ),
  reviewFromMonth: month.optional(),
});

export const goalContributionEstimate = z.strictObject({
  status: z.enum(['ready', 'insufficient_history', 'zero_surplus', 'no_goals']),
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
  allocations: z.array(
    z.strictObject({
      goalId: z.uuid(),
      goalName: ledgerLabel,
      targetDate: z.iso.date(),
      remainingTargetMinor: nonnegativeMinor,
      monthlyNeedMinor: nonnegativeMinor,
      monthlyMinor: nonnegativeMinor,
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
