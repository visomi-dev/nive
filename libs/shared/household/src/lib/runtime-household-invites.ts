import { deviceActionSchema } from '@visomi-stack/shared-db';
import { z } from 'zod';

export const runtimeHouseholdInvitesPath = '/household-invites';
export const runtimeHouseholdInvitesRoute = `/tenants/:tenantId/scopes/:scopeId/domains/private-resources${runtimeHouseholdInvitesPath}`;
export const runtimeHouseholdInvitesVersion = 1;
export const householdInviteLimit = 32;

const versionSchema = z.literal(runtimeHouseholdInvitesVersion);
const inviteState = z.strictObject({ expiresAt: z.iso.datetime(), requested: z.boolean() });

export const runtimePendingInviteSchema = inviteState.extend({ id: z.uuid() });

export const runtimeInviteEmailSchema = z.string().min(3).max(254);
const commandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('create'), email: runtimeInviteEmailSchema }),
  z.strictObject({ action: z.literal('cancel'), id: z.uuid(), expected: inviteState.optional() }),
]);

export const runtimeHouseholdInvitesRequestSchema = z.strictObject({
  version: versionSchema,
  command: commandSchema,
  authorization: deviceActionSchema,
});

export function runtimeHouseholdInvitesBody(version: number, command: RuntimeHouseholdInviteCommand, csrf = '') {
  return [
    'household-invites',
    version,
    csrf,
    command.action,
    command.action === 'create' ? command.email : null,
    command.action === 'cancel' ? command.id : null,
    command.action === 'cancel' && command.expected ? [command.expected.expiresAt, command.expected.requested] : null,
  ];
}

export type RuntimePendingInvite = z.infer<typeof runtimePendingInviteSchema>;
export type RuntimeHouseholdInviteCommand = z.infer<typeof commandSchema>;
export type RuntimeHouseholdInvitesRequest = z.infer<typeof runtimeHouseholdInvitesRequestSchema>;
