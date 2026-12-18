import {
  householdCreatedInviteSchema,
  householdDirectorySchema,
  householdInvitePreviewSchema,
  householdInviteSecretSchema,
  householdInviteOriginSchema,
  householdParticipantsSchema,
  householdRemovalSchema,
} from '@nive/household/access';
import {
  deviceChallengeSchema,
  deviceActionSchema,
  deviceProofSchema,
  membershipRecordSchema,
  membershipRevocationReceiptSchema,
  pairingCodeExchangeSchema,
  pairingCodeMessageSchema,
} from '@visomi-stack/shared-db';
import { defineRoute, type RequestSchema } from '@visomi-stack/web-backend-shared';
import { z } from 'zod';

import { targetSchema } from '../access/contracts';
import { emailSchema } from '../auth/email/schema';
import { commonErrors, cookieSecurity, csrfSecurity } from '../auth/shared/contracts';
import { enrollmentRequestSchema } from '../db/device-schemas';

export const householdDomain = 'private-resources';
const path = '/tenants/:tenantId/scopes/:scopeId/domains/private-resources/devices/household';
const invite = targetSchema.extend({ id: z.uuid() });
const member = targetSchema.extend({ id: z.uuid() });
const acknowledged = z.strictObject({ changed: z.literal(true) });
const approval = z.strictObject({ generation: z.number().int().positive(), epoch: z.number().int().positive() });

export const enrollmentBody = z.discriminatedUnion('step', [
  z.strictObject({ step: z.literal('preview'), secret: householdInviteSecretSchema }),
  z.strictObject({ step: z.literal('request'), secret: householdInviteSecretSchema, device: enrollmentRequestSchema }),
  z.strictObject({ step: z.literal('publish'), secret: householdInviteSecretSchema, proof: deviceProofSchema }),
  z.strictObject({
    step: z.literal('code'),
    secret: householdInviteSecretSchema,
    requestId: z.uuid(),
    message: pairingCodeMessageSchema.optional(),
  }),
  z.strictObject({ step: z.literal('cancel'), secret: householdInviteSecretSchema, requestId: z.uuid() }),
]);
export type HouseholdEnrollmentStep = z.infer<typeof enrollmentBody>;

function route(method: 'get' | 'post' | 'delete') {
  return function contract<S extends RequestSchema>(
    operationId: string,
    suffix: string,
    summary: string,
    request: S,
    response: z.ZodType,
  ) {
    return defineRoute({
      method,
      path: path + suffix,
      operationId,
      tags: ['persistence'],
      summary,
      security: method === 'get' ? cookieSecurity : csrfSecurity,
      request,
      responses: {
        ...commonErrors,
        200: { description: summary, content: { 'application/json': { schema: response } } },
      },
    });
  };
}

const get = route('get');
const post = route('post');
const remove = route('delete');

export const householdContracts = {
  participants: post(
    'household_participants',
    '/participants',
    'List Household participant IDs and display labels for an enrolled device',
    z.object({
      params: targetSchema,
      body: z.strictObject({ authorization: deviceActionSchema }),
    }),
    householdParticipantsSchema,
  ),
  directory: get(
    'household_directory',
    '',
    'List Household members and administrative work',
    z.object({ params: targetSchema }),
    householdDirectorySchema,
  ),
  clearLabels: post(
    'household_labels_clear',
    '/labels/clear',
    'Clear legacy labels after the owner saves the encrypted ledger',
    z.object({
      params: targetSchema,
      body: z.strictObject({
        revision: z.number().int().positive(),
        members: z.array(z.uuid()).max(1000),
        invites: z.array(z.uuid()).max(32),
      }),
    }),
    acknowledged,
  ),
  invite: post(
    'household_invite_create',
    '/invites',
    'Create a pending Household invitation',
    z.object({
      params: targetSchema,
      body: z.strictObject({ email: emailSchema }),
    }),
    householdCreatedInviteSchema,
  ),
  cancel: remove(
    'household_invite_revoke',
    '/invites/:id',
    'Revoke a pending Household invitation',
    z.object({ params: invite }),
    acknowledged,
  ),
  enrollment: post(
    'household_enrollment',
    '/invites/:id/enrollment',
    'Authenticate an invited device without granting vault access',
    z.object({
      params: invite,
      body: enrollmentBody,
    }),
    z.union([householdInvitePreviewSchema, deviceChallengeSchema, pairingCodeExchangeSchema, acknowledged]),
  ),
  review: get(
    'household_enrollment_review',
    '/invites/:id/review',
    'Review possession proof for an invited device',
    z.object({ params: invite }),
    deviceProofSchema,
  ),
  origin: get(
    'household_enrollment_origin',
    '/invites/:id/origin',
    'Read coarse device details for the pending Household request',
    z.object({ params: invite }),
    householdInviteOriginSchema,
  ),
  code: post(
    'household_enrollment_code',
    '/invites/:id/code',
    'Relay public messages to the reviewing Household administrator',
    z.object({
      params: invite,
      body: z.strictObject({ message: pairingCodeMessageSchema.optional() }),
    }),
    pairingCodeExchangeSchema,
  ),
  approve: post(
    'household_enrollment_approve',
    '/invites/:id/approve',
    'Approve the invited Household membership and device',
    z.object({
      params: invite,
      body: membershipRecordSchema,
    }),
    approval,
  ),
  role: post(
    'household_member_role',
    '/members/:id/role',
    'Appoint or demote a Household co-admin',
    z.object({
      params: member,
      body: z.strictObject({ role: z.enum(['member', 'co-admin']) }),
    }),
    acknowledged,
  ),
  removal: get(
    'household_member_removal_review',
    '/members/:id/removal',
    'Review identities affected by removing a Household member',
    z.object({ params: member }),
    householdRemovalSchema,
  ),
  remove: post(
    'household_member_remove',
    '/members/:id/remove',
    'Revoke Household access and commit signed removal',
    z.object({
      params: member,
      body: membershipRecordSchema,
    }),
    membershipRevocationReceiptSchema,
  ),
};
