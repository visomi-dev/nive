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

const calculatedMinor = z.string().regex(/^(0|-?[1-9][0-9]{0,22})$/);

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
