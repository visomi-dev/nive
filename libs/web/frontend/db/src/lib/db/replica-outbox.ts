import { z } from 'zod';
import {
  dataEnvelopeSchema,
  maxSyncBatchWrites,
  operationIdSchema,
  syncPendingWriteSchema,
  VaultError,
} from '@visomi-stack/shared-db';

import { batchProvenUnpublished, outboxVersion, requireSameWriteTargets } from '../sync/pending-write';
import type { PendingWrite, ReplicaPin } from '../sync/replica';

import type { ReplicaDatabase } from './database';

export const outboxSchema = z.strictObject({
  version: z.literal(outboxVersion),
  value: syncPendingWriteSchema,
  seen: z.boolean(),
  draft: z.boolean().optional(),
  needsRebase: z.literal(true).optional(),
  observed: z.number().int().min(0).max(maxSyncBatchWrites).optional(),
});

export type StoredOutbox = z.output<typeof outboxSchema>;

const draftAssociationSchema = z.strictObject({ operationId: operationIdSchema, draftId: z.uuid() });

// Draft associations use a separate key space from the pending writes.
function draftAssociationTable(database: ReplicaDatabase) {
  return database.table<z.infer<typeof draftAssociationSchema>, [string, string]>('outbox');
}

export async function setOutboxDraft(
  database: ReplicaDatabase,
  id: string,
  operationId: string,
  draftId?: string,
): Promise<void> {
  const table = draftAssociationTable(database);
  const key: [string, string] = ['local-draft', id];

  if (draftId === undefined) {
    await table.delete(key);
  } else {
    await table.put(draftAssociationSchema.parse({ operationId, draftId }), key);
  }
}

async function outboxDraftId(database: ReplicaDatabase, id: string, operationId: string) {
  const raw = await draftAssociationTable(database).get(['local-draft', id]);
  const association = draftAssociationSchema.safeParse(raw).data;

  return association?.operationId === operationId ? association.draftId : undefined;
}

export function requireEditableDraft(pending: StoredOutbox | undefined, write: PendingWrite, operationId: string) {
  // A claimed operation may already have reached the server.
  if (
    !pending?.draft ||
    pending.value.writes.length !== 1 ||
    write.writes.length !== 1 ||
    pending.seen ||
    pending.needsRebase ||
    pending.value.operationId !== operationId ||
    pending.value.writes[0].expectedRevision !== write.writes[0].expectedRevision
  ) {
    throw new VaultError('revision-conflict');
  }

  requireSameWriteTargets(pending.value, write);
}

export function requirePendingReplacement(
  raw: unknown,
  pending: StoredOutbox | undefined,
  write: PendingWrite,
  {
    replaceDraft,
    replaceRejected,
    expected,
  }: {
    replaceDraft?: string;
    replaceRejected?: string;
    expected?: ReplicaPin;
  },
) {
  if (replaceRejected !== undefined) {
    if (
      !expected ||
      replaceDraft !== undefined ||
      pending?.value.operationId !== replaceRejected ||
      !batchProvenUnpublished(pending.value, pending, expected.cursor)
    ) {
      throw new VaultError('revision-conflict');
    }

    return;
  }

  if (replaceDraft !== undefined) {
    requireEditableDraft(pending, write, replaceDraft);

    return;
  }

  if (raw !== undefined && (!pending || JSON.stringify(pending.value) !== JSON.stringify(write))) {
    throw new VaultError('revision-conflict');
  }
}

export const localDraftSchema = z.union([dataEnvelopeSchema, z.array(dataEnvelopeSchema).min(1)]);

export type StoredDraft = z.infer<typeof localDraftSchema>;
export type DraftToDiscard = { id: string; key: string; envelope: StoredDraft; current: () => void };

export const draftKey = (key: string) => JSON.stringify(['local-draft', key]);

export function readLocalDraft(value: unknown): StoredDraft | undefined {
  const draft = localDraftSchema.safeParse(value);

  if (value !== undefined && !draft.success) {
    throw new VaultError('corrupt');
  }

  return draft.data;
}

export async function consumeLocalDraft(
  database: ReplicaDatabase,
  draft: { key: string; envelope: StoredDraft },
  pending: unknown,
  current?: () => void,
): Promise<void> {
  const key = draftKey(draft.key);
  const raw = await database.outbox.get(key);
  const stored = readLocalDraft(raw);

  current?.();

  if (pending !== undefined || !sameDraft(stored, draft.envelope)) {
    throw new VaultError('revision-conflict');
  }

  await database.outbox.delete(key);
}

export async function removeOutbox(
  database: ReplicaDatabase,
  id: string,
  operationId: string,
  draft?: DraftToDiscard,
): Promise<boolean | void> {
  draft?.current();

  const draftId = await (draft && outboxDraftId(database, id, operationId));

  if (draft && draftId === draft.id) {
    const key = draftKey(draft.key);
    const stored = await database.outbox.get(key);

    if (sameDraft(readLocalDraft(stored), draft.envelope)) {
      await database.outbox.delete(key);
    }
  }

  await database.outbox.delete(id);

  await setOutboxDraft(database, id, operationId);

  draft?.current();

  return draft && draftId !== undefined;
}

export function sameDraft(left?: StoredDraft, right?: StoredDraft): boolean {
  return (
    JSON.stringify(left && localDraftSchema.parse(left)) === JSON.stringify(right && localDraftSchema.parse(right))
  );
}
