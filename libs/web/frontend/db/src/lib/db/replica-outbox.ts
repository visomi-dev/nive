import { z } from 'zod';
import {
  dataEnvelopeSchema,
  deviceActionSchema,
  maxSyncBatchWrites,
  operationIdSchema,
  serializeDataEnvelope,
  syncPendingWriteSchema,
  syncWriteSchema,
  VaultError,
  type SyncEvent,
  type SyncStateUnit,
} from '@visomi-stack/shared-db';

import {
  observePendingWrite,
  outboxVersion,
  recoverPendingWrite,
  requireSameWriteTargets,
} from '../sync/pending-write';
import type { PendingWrite } from '../sync/replica';

import type { ReplicaDatabase } from './database';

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

export async function putOutbox(database: ReplicaDatabase, id: string, entry: StoredOutbox): Promise<void> {
  const { value, seen, draft, needsRebase } = entry;

  await database.outbox.put(value.protocol === 1 ? { value, seen, draft, needsRebase } : entry, id);
}

export function recoverBrowserOutbox(
  entry: StoredOutbox,
  units: readonly SyncStateUnit[],
  events: readonly SyncEvent[],
) {
  const { value } = entry;

  if (value.protocol === 2) {
    return recoverPendingWrite(value, entry, units, events);
  }

  const unit = units.find(({ objectId }) => objectId === value.envelope.context.objectId);
  const exactEnvelope =
    unit?.envelope && serializeDataEnvelope(unit.envelope) === serializeDataEnvelope(value.envelope);

  // Acknowledgment survives a snapshot only with authenticated evidence of the exact write.
  if (entry.seen || exactEnvelope || observePendingWrite(value, events).seen) {
    return { seen: true, observed: 1, needsRebase: undefined };
  }

  return { seen: false, observed: 0, needsRebase: true as const };
}

const draftAssociationSchema = z.strictObject({ operationId: operationIdSchema, draftId: z.uuid() });

// Older clients only look up string keys and never enumerate the outbox store.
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
