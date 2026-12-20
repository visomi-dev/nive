import { currency, movementNote, positiveMinor } from '@nive/finance';
import { z } from 'zod';

export const sharedExpenseDraftSchema = z.strictObject({
  date: z.iso.date(),
  amount: z.strictObject({ minor: positiveMinor, currency }),
  note: movementNote,
});

export type SharedExpenseDraft = z.infer<typeof sharedExpenseDraftSchema>;
