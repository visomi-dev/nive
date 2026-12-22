import { z } from 'zod';
import {
  dataEnvelopeSchema,
  deviceActionSchema,
  maxSyncBatchWrites,
  syncPendingWriteSchema,
  syncWriteSchema,
  VaultError,
} from '@visomi-stack/shared-db';

import { outboxVersion, requireSameWriteTargets } from '../sync/pending-write';
import type { PendingWrite } from '../sync/replica';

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
  localDraftId: z.uuid().optional(),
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

export function requireEditableDraft(pending: StoredOutbox | undefined, write: PendingWrite, operationId: string) {
  // Legacy and claimed operations may already have reached the server.
  if (
    !pending?.draft ||
    pending.value.protocol !== 1 ||
    write.protocol !== 1 ||
    pending.seen ||
    pending.needsRebase ||
    pending.value.operationId !== operationId ||
    pending.value.expectedRevision !== write.expectedRevision
  ) {
    throw new VaultError('revision-conflict');
  }

  requireSameWriteTargets(pending.value, write);
}

export const localDraftSchema = z.union([dataEnvelopeSchema, z.array(dataEnvelopeSchema).min(1)]);

export type StoredDraft = z.infer<typeof localDraftSchema>;

export function readLocalDraft(value: unknown): StoredDraft | undefined {
  const draft = localDraftSchema.safeParse(value);

  if (value !== undefined && !draft.success) {
    throw new VaultError('corrupt');
  }

  return draft.data;
}

export function sameDraft(left?: StoredDraft, right?: StoredDraft): boolean {
  return (
    JSON.stringify(left && localDraftSchema.parse(left)) === JSON.stringify(right && localDraftSchema.parse(right))
  );
}
