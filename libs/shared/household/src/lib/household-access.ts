import { keyDomainSchema, pairingOriginSchema } from '@visomi-stack/shared-db';
import { z } from 'zod';

export const householdLedgerObjectId = '7fbff843-c5bc-41bd-9800-74f8659ed99e';
export const householdRoleSchema = z.enum(['owner', 'co-admin', 'member']);
export const householdLabelSchema = z.string().trim().min(1).max(80);
export const householdParticipantsSchema = z.array(
  z.strictObject({ id: z.uuid(), label: householdLabelSchema.nullable() }),
);
export type HouseholdParticipants = z.infer<typeof householdParticipantsSchema>;

export function householdParticipantsBody(csrf: string) {
  return ['household-participants', 1, csrf];
}

export const householdInviteSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const householdInviteLinkSchema = z.strictObject({
  tenantId: z.uuid(),
  scopeId: z.uuid(),
  id: z.uuid(),
  secret: householdInviteSecretSchema,
});
export const householdInvitePreviewSchema = z.strictObject({
  label: householdLabelSchema.nullable(),
  key: keyDomainSchema,
  expiresAt: z.iso.datetime(),
});
export const householdCreatedInviteSchema = z.strictObject({
  id: z.uuid(),
  secret: householdInviteSecretSchema,
});
const pendingInvite = z.strictObject({
  id: z.uuid(),
  label: householdLabelSchema.nullable(),
  expiresAt: z.iso.datetime(),
  enrollmentReady: z.boolean(),
});

export const householdDirectorySchema = z.strictObject({
  role: householdRoleSchema,
  self: z.uuid(),
  members: z.array(
    z.strictObject({
      id: z.uuid(),
      label: householdLabelSchema.nullable(),
      role: householdRoleSchema,
    }),
  ),
  invites: z.array(pendingInvite),
  retiredLabels: householdParticipantsSchema.optional(),
});
export const householdRemovalSchema = z.strictObject({ ids: z.array(z.uuid()), checkpoint: z.string() });
export type HouseholdRole = z.infer<typeof householdRoleSchema>;
export type HouseholdInviteLink = z.infer<typeof householdInviteLinkSchema>;
export type HouseholdDirectory = z.infer<typeof householdDirectorySchema>;

export const householdInviteOriginSchema = z.strictObject({
  origin: pairingOriginSchema.nullable(),
  memberId: z.uuid(),
});
