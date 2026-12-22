import {
  dataEnvelopeSchema,
  deviceProofSchema,
  membershipPinSchema,
  membershipRecordSchema,
  signingPinSchema,
  syncHeadSchema,
  syncStateUnitSchema,
  wrappedKeySchema,
  wrappingContextSchema,
} from '@visomi-stack/shared-db';
import { z } from 'zod';

import { batchNotices, legacyBatchNotice, persistedRuntimeOutbox } from './vault-outbox';

export const pinSchema = syncHeadSchema.extend({
  generation: z.number().int().positive(),
  epoch: z.number().int().positive(),
});

export const enrollment = z.strictObject({
  binding: wrappingContextSchema,
  anchor: membershipPinSchema,
  initializing: z.strictObject({ primary: membershipRecordSchema, recovery: membershipRecordSchema }).optional(),
  joining: z.strictObject({ proof: deviceProofSchema, signer: signingPinSchema, r2: z.string() }).optional(),
});
export const objectFence = syncStateUnitSchema.extend({ envelope: z.null() });

export const pinWrappingSchema = z.enum(['pin-only-v1', 'keychain-v2']);
export type PinWrapping = z.infer<typeof pinWrappingSchema>;

export const snapshot = z
  .strictObject({
    pinWrapping: pinWrappingSchema.optional(),
    version: z.literal(1),
    revoked: z.boolean(),
    enrollment: enrollment.optional(),
    keys: z.record(
      z.string(),
      z.strictObject({ envelope: wrappedKeySchema, used: z.number().int().min(0).max(1_048_576) }),
    ),
    units: z.record(z.string(), dataEnvelopeSchema),
    objects: z.record(z.string(), z.union([dataEnvelopeSchema, objectFence])),
    pin: pinSchema,
    notices: batchNotices.optional(),
    discardedBatch: legacyBatchNotice.optional(),
    outbox: persistedRuntimeOutbox.optional(),
  })
  .transform(({ notices, discardedBatch, ...state }) => ({
    ...state,
    notices: notices ?? (discardedBatch ? [discardedBatch] : []),
  }));

export type Snapshot = z.infer<typeof snapshot>;
export type Enrollment = z.infer<typeof enrollment>;
export const initialSnapshot = (): Snapshot => ({
  version: 1,
  revoked: false,
  keys: {},
  units: {},
  objects: {},
  notices: [],
  pin: { cursor: 0, checkpoint: null, generation: 1, epoch: 1 },
});
