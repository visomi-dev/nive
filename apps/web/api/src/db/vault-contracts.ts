import { defineRoute } from '@visomi-stack/web-backend-shared';
import {
  deviceChallengeSchema,
  deviceProofSchema,
  exampleVaultPairingListSchema,
  keyDomainSchema,
  membershipLogSchema,
  membershipRecordSchema,
  membershipRevocationReceiptSchema,
  pairingCodeExchangeSchema,
  pairingCodeMessageSchema,
  syncPushRequestSchema,
  syncPushReceiptSchema,
  syncReadSchema,
  syncPageSchema,
  syncHeadSchema,
  syncRecoverySchema,
  syncStateProofSchema,
} from '@visomi-stack/shared-db';
import { z } from 'zod';

import { targetSchema } from '../access/contracts';
import { commonErrors, cookieSecurity, csrfSecurity } from '../auth/shared/contracts';

import { bootstrapSchema, enrollmentRequestSchema } from './device-schemas';

const params = targetSchema.extend({ domain: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/) });
const path = '/tenants/:tenantId/scopes/:scopeId/domains/:domain';
const pairingPath = '/tenants/:tenantId/scopes/:scopeId/domains/private-resources/devices/pairing';
const version = z.number().int().positive();
const state = z.strictObject({ generation: version, epoch: version, phase: z.enum(['ready', 'rotating']).optional() });
const response = (schema: z.ZodType) => ({
  ...commonErrors,
  200: {
    description: 'Authorized protocol result; cloud login does not unwrap client keys.',
    content: { 'application/json': { schema } },
  },
});
const base = {
  tags: ['persistence'],
  security: csrfSecurity,
  description:
    'Each operation checks current scope authority. Vault unlock and device key possession are separate from account authentication.',
};

export const vaultContracts = {
  pairings: defineRoute({
    ...base,
    security: cookieSecurity,
    method: 'get',
    path: '/pairing-requests',
    operationId: 'vault_pairing_requests',
    summary: 'Find pending requests for the current account’s Vault workspaces',
    request: z.object({}),
    responses: response(exampleVaultPairingListSchema),
  }),
  publishPairing: defineRoute({
    ...base,
    method: 'post',
    path: pairingPath,
    operationId: 'vault_pairing_publish',
    summary: 'Publish a proved Vault request for review',
    request: z.object({ params: targetSchema, body: deviceProofSchema }),
    responses: response(deviceProofSchema),
  }),
  readPairing: defineRoute({
    ...base,
    security: cookieSecurity,
    method: 'get',
    path: `${pairingPath}/:id`,
    operationId: 'vault_pairing_read',
    summary: 'Read a currently pending Vault request',
    request: z.object({ params: targetSchema.extend({ id: z.uuid() }) }),
    responses: response(deviceProofSchema),
  }),
  cancelPairing: defineRoute({
    ...base,
    method: 'delete',
    path: `${pairingPath}/:id`,
    operationId: 'vault_pairing_cancel',
    summary: 'Retire the current account’s active Vault request',
    request: z.object({ params: targetSchema.extend({ id: z.uuid() }) }),
    responses: response(z.strictObject({ cancelled: z.literal(true) })),
  }),
  readPairingCode: defineRoute({
    ...base,
    security: cookieSecurity,
    method: 'get',
    path: `${pairingPath}/:id/code`,
    operationId: 'vault_pairing_code_read',
    summary: 'Read the public messages for a pending pairing',
    request: z.object({ params: targetSchema.extend({ id: z.uuid() }) }),
    responses: response(pairingCodeExchangeSchema),
  }),
  writePairingCode: defineRoute({
    ...base,
    method: 'post',
    path: `${pairingPath}/:id/code`,
    operationId: 'vault_pairing_code_write',
    summary: 'Store the next public pairing message once',
    request: z.object({ params: targetSchema.extend({ id: z.uuid() }), body: pairingCodeMessageSchema }),
    responses: response(z.strictObject({ accepted: z.literal(true) })),
  }),
  request: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/devices/request`,
    operationId: 'vault_device_request',
    summary: 'Issue a five-minute single-use possession challenge',
    request: z.object({ params, body: enrollmentRequestSchema }),
    responses: response(deviceChallengeSchema),
  }),
  bootstrap: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/devices/bootstrap`,
    operationId: 'vault_device_bootstrap',
    summary: 'Initialize an empty key scope with owner possession proof',
    request: z.object({ params, body: bootstrapSchema }),
    responses: response(state),
  }),
  approve: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/devices/approve`,
    operationId: 'vault_device_approve',
    summary: 'Approve a proved recipient with an authorized device signature',
    request: z.object({ params, body: membershipRecordSchema }),
    responses: response(state),
  }),
  roster: defineRoute({
    ...base,
    security: cookieSecurity,
    method: 'get',
    path: `${path}/devices`,
    operationId: 'vault_devices',
    summary: 'Read authorized device public keys and generation',
    request: z.object({ params }),
    responses: response(
      z.strictObject({
        key: keyDomainSchema,
        epoch: version,
        phase: z.enum(['ready', 'rotating']),
        objectBackup: z.literal(true).optional(),
        household: z.literal(true).optional(),
        membership: membershipLogSchema,
        history: z.array(version).max(66),
        devices: z.array(
          z.strictObject({
            id: z.uuid(),
            ownerId: z.uuid(),
            signing: z.string(),
            encryption: z.string(),
            revokedAt: z.string().nullable(),
            removalRequested: z.boolean(),
            localAgent: z.boolean(),
            approvedAt: z.iso.datetime().optional(),
          }),
        ),
      }),
    ),
  }),
  delivery: defineRoute({
    ...base,
    security: cookieSecurity,
    method: 'get',
    path: `${path}/devices/:id/delivery`,
    operationId: 'vault_device_delivery',
    summary: 'Read an active device delivery for its current owner',
    request: z.object({ params: params.extend({ id: z.uuid() }) }),
    responses: response(membershipRecordSchema),
  }),
  revoke: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/devices/revoke`,
    operationId: 'vault_device_revoke',
    summary: 'Revoke a device and block writes until rotation commits',
    request: z.object({ params, body: membershipRecordSchema }),
    responses: response(membershipRevocationReceiptSchema),
  }),
  rotate: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/devices/rotate`,
    operationId: 'vault_device_rotate',
    summary: 'Atomically install a generation for every remaining active device',
    request: z.object({ params, body: membershipRecordSchema }),
    responses: response(state),
  }),
  pull: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/sync/pull`,
    operationId: 'vault_sync_pull',
    summary: 'Read a bounded ciphertext event page after a pinned checkpoint',
    request: z.object({ params, body: syncReadSchema }),
    responses: response(z.union([syncPageSchema, syncRecoverySchema])),
  }),
  checkpoint: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/sync/checkpoint`,
    operationId: 'vault_sync_checkpoint',
    summary: 'Publish a signed checkpoint for the current inline ciphertext state',
    request: z.object({ params, body: syncStateProofSchema }),
    responses: response(syncHeadSchema),
  }),
  push: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/sync/push`,
    operationId: 'vault_sync_push',
    summary: 'Commit signed ciphertext with revision, cursor and generation barriers',
    request: z.object({ params, body: syncPushRequestSchema }),
    responses: response(z.union([syncPushReceiptSchema, syncHeadSchema])),
  }),
};
