import {
  devicePublicKeysSchema,
  membershipRecordSchema,
  protocolIdSchema,
  recoveryCopySchema,
} from '@visomi-stack/shared-db';
import { z } from 'zod';

export const enrollmentRequestSchema = z.strictObject({ deviceId: protocolIdSchema, keys: devicePublicKeysSchema });
export const deviceRequestSchema = enrollmentRequestSchema.extend({ recovery: z.literal(true).optional() });

export const recoveryReplacementSchema = z.strictObject({
  revoke: membershipRecordSchema,
  rotate: membershipRecordSchema,
});

export const bootstrapSchema = z.strictObject({
  primary: membershipRecordSchema,
  recovery: membershipRecordSchema.optional(),
  recoveryCopy: recoveryCopySchema.optional(),
});
