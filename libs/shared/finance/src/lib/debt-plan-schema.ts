import { z } from 'zod';

import { currency, debtProfile, ledgerLabel, positiveMinor } from './accounts';

const month = z.string().regex(/^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/);
const nonnegativeMinor = z.string().regex(/^(0|[1-9][0-9]{0,22})$/);

export const debtPlanPeriod = z.strictObject({
  currency,
  startMonth: month,
});

export const debtPlanInput = debtPlanPeriod.extend({
  monthlyCapMinor: positiveMinor,
  strategy: z.enum(['avalanche', 'snowball']),
});

const debtBalance = z.strictObject({
  accountId: z.uuid(),
  accountName: ledgerLabel,
  owedMinor: nonnegativeMinor,
  profile: debtProfile,
});

export const debtListing = debtBalance.extend({ currency });
export const debtPlanSnapshot = debtPlanInput.extend({
  balanceDate: z.iso.date().optional(),
  debts: z.array(debtBalance).min(1).max(100),
});
export type DebtPlanSnapshot = z.infer<typeof debtPlanSnapshot>;

export const debtPlanRevision = z.union([debtPlanSnapshot, debtPlanPeriod.extend({ cancelled: z.literal(true) })]);
export type DebtPlanRevision = z.infer<typeof debtPlanRevision>;

export const debtPlanProposal = z.strictObject({
  snapshot: debtPlanSnapshot,
  previousPlansDigest: z.hash('sha256'),
});

export const debtPlanCancellation = debtPlanPeriod.extend({ previousPlansDigest: z.hash('sha256') });

export const debtForecast = z.strictObject({
  status: z.enum(['paid_off', 'shortfall', 'non_amortizing', 'horizon']),
  shortfall: z.strictObject({ month, requiredMinor: nonnegativeMinor, shortfallMinor: nonnegativeMinor }).optional(),
  debts: z.array(
    debtBalance.pick({ accountId: true, accountName: true, owedMinor: true }).extend({
      firstPaymentMinor: nonnegativeMinor,
      estimatedPayoffDate: z.iso.date().nullable(),
      estimatedInterestMinor: nonnegativeMinor.nullable(),
    }),
  ),
});

export const debtPaymentLine = debtBalance.pick({ accountId: true, accountName: true }).extend({
  currency,
  plannedMinor: nonnegativeMinor,
  paidMinor: nonnegativeMinor,
  remainingMinor: nonnegativeMinor,
});
