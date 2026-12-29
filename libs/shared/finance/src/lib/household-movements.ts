import { z } from 'zod';

import type { Ledger, MovementInput } from './ledger';

export const householdCopySchema = z.strictObject({
  tenantId: z.uuid(),
  scopeId: z.uuid(),
  entryId: z.uuid(),
  kind: z.enum(['expense', 'contribution']),
});
export type HouseholdCopy = z.infer<typeof householdCopySchema>;

export const householdLinkSchema = z.union([householdCopySchema, z.strictObject({ kind: z.literal('withdrawal') })]);

// Household transfers retain their reported kind without changing the underlying account effect.
export function movementKind({
  movement,
  householdLink,
}: Pick<Ledger['movements'][number], 'movement' | 'householdLink'>): MovementInput['kind'] {
  if (householdLink?.kind === 'contribution' || householdLink?.kind === 'withdrawal') {
    return 'transfer';
  }

  return movement.kind;
}

export const movementReportKindSchema = z.enum(['income', 'expense', 'transfer', 'household-expense']);

export function movementReportKind(
  entry: Pick<Ledger['movements'][number], 'movement' | 'householdLink'>,
): z.infer<typeof movementReportKindSchema> {
  if (entry.movement.kind === 'expense' && entry.householdLink?.kind === 'expense') {
    return 'household-expense';
  }

  return movementKind(entry);
}
