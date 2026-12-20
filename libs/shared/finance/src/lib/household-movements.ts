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

// Reports classify household transfers separately while account balances keep the original direction.
export function movementKind({
  movement,
  householdLink,
}: Pick<Ledger['movements'][number], 'movement' | 'householdLink'>): MovementInput['kind'] {
  if (householdLink?.kind === 'contribution' || householdLink?.kind === 'withdrawal') {
    return 'transfer';
  }

  return movement.kind;
}
