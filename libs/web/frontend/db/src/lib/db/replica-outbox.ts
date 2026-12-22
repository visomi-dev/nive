import { z } from 'zod';
import {
  deviceActionSchema,
  maxSyncBatchWrites,
  syncPendingWriteSchema,
  syncWriteSchema,
} from '@visomi-stack/shared-db';

import { outboxVersion } from '../sync/pending-write';

const singleOutbox = z.strictObject({
  value: syncWriteSchema,
  seen: z.boolean(),
  draft: z.boolean().optional(),
  needsRebase: z.literal(true).optional(),
});
const currentOutbox = singleOutbox.extend({
  version: z.literal(outboxVersion),
  value: syncPendingWriteSchema,
  observed: z.number().int().min(0).max(maxSyncBatchWrites).optional(),
});
const legacyOutbox = singleOutbox.extend({
  value: syncWriteSchema.extend({ authorization: deviceActionSchema.omit({ target: true }) }),
});

export type StoredOutbox = z.output<typeof currentOutbox>;

export const outboxSchema = z.union([
  currentOutbox,
  singleOutbox.transform((entry): StoredOutbox => ({ ...entry, version: outboxVersion })),
  legacyOutbox.transform(({ value, ...entry }): StoredOutbox => ({
    ...entry,
    version: outboxVersion,
    value: { ...value, authorization: { ...value.authorization, target: value.envelope.context.target } },
    // A legacy proof requires exact acknowledgment in history or explicit resolution.
    ...(entry.seen ? {} : { needsRebase: true as const }),
  })),
]);

export type PersistedOutbox = z.input<typeof outboxSchema>;
