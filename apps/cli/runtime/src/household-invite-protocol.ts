import { householdLabelSchema, runtimeInviteEmailSchema, runtimePendingInviteSchema } from '@nive/household/access';
import { z } from 'zod';

export const householdInviteInput = {
  email: runtimeInviteEmailSchema.trim().regex(/^[^\s@<>\p{Cc}]+@[^\s@<>\p{Cc}]+\.[^\s@<>\p{Cc}]+$/u),
  name: householdLabelSchema,
  language: z.enum(['en', 'es']).default('en'),
};
export const householdInviteCancelInput = { id: z.uuid() };

export const householdInviteCommand = z.strictObject({
  kind: z.literal('household-invites'),
  command: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('list') }),
    z.strictObject({ action: z.literal('create'), ...householdInviteInput }),
    z.strictObject({ action: z.literal('cancel'), ...householdInviteCancelInput }),
  ]),
});

export const householdInviteReply = z.strictObject({
  status: z.enum([
    'invitations',
    'invitation-created',
    'invitation-cancelled',
    'invitation-uncertain',
    'invitation-label-rejected',
  ]),
  data: z.strictObject({
    invites: z.array(runtimePendingInviteSchema.extend({ name: householdLabelSchema.nullable() })).optional(),
    id: z.uuid().optional(),
    link: z.url({ protocol: /^https?$/ }).optional(),
    message: z.string(),
  }),
});

export type HouseholdInviteCommand = z.infer<typeof householdInviteCommand>['command'];
export type HouseholdInviteReply = z.infer<typeof householdInviteReply>;

export function incompleteInvitation(status: string) {
  return status === 'invitation-uncertain' || status === 'invitation-label-rejected';
}
