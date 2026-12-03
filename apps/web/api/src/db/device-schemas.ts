import {
  deviceActionSchema,
  deviceDeliverySchema,
  deviceHistorySchema,
  deviceProofSchema,
  devicePublicKeysSchema,
  membershipRecordSchema,
  protocolIdSchema,
} from '@visomi-stack/shared-db';
import { z } from 'zod';

export const enrollmentRequestSchema = z.strictObject({ deviceId: protocolIdSchema, keys: devicePublicKeysSchema });
export const approvalSchema = z.strictObject({
  proof: deviceProofSchema,
  delivery: deviceDeliverySchema,
  history: deviceHistorySchema.optional(),
  authorization: deviceActionSchema,
});
export const bootstrapSchema = z.strictObject({
  primary: membershipRecordSchema,
  recovery: membershipRecordSchema.optional(),
});
export const enrollmentApprovalSchema = z.union([approvalSchema, membershipRecordSchema]);
