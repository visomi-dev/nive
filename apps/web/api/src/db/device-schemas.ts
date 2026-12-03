import { devicePublicKeysSchema, membershipRecordSchema, protocolIdSchema } from '@visomi-stack/shared-db';
import { z } from 'zod';

export const enrollmentRequestSchema = z.strictObject({ deviceId: protocolIdSchema, keys: devicePublicKeysSchema });
export const bootstrapSchema = z.strictObject({
  primary: membershipRecordSchema,
  recovery: membershipRecordSchema.optional(),
});
