import { currency } from '@nive/finance';
import { householdLabelSchema } from '@nive/household';
import { z } from 'zod';

export const renameHouseholdOwnerInput = z.strictObject({ name: householdLabelSchema });
export const createHouseholdProfileInput = renameHouseholdOwnerInput.extend({
  currency,
  householdName: householdLabelSchema.optional(),
});

export const householdProfileCommand = z.strictObject({
  kind: z.literal('household-profile'),
  profile: z.discriminatedUnion('kind', [
    createHouseholdProfileInput.extend({ kind: z.literal('create') }),
    renameHouseholdOwnerInput.extend({ kind: z.literal('rename') }),
  ]),
});

export type HouseholdProfile = z.output<typeof householdProfileCommand>['profile'];
