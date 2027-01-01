import { randomUUID } from 'node:crypto';

import {
  assistantJobKeyKind,
  createOperationId,
  dataEnvelopeSchema,
  serializeDataEnvelope,
  syncPushRequestSchema,
  syncStateUnit,
  vaultLocalKey,
  vaultProductSchema,
} from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { BackupPayloads, type BackupReference } from './backup-payload';
import { publicHash } from './device-proof';
import { permitsJobKeys } from './sync-state';

it.each(vaultProductSchema.options)(
  'reads an opaque Personal job key for %s, rejects Household and denies publishing the new kind',
  async (product) => {
    const id = randomUUID();
    const key = { ...vaultLocalKey({ product, tenantId: randomUUID(), scopeId: id }), generation: 1 };
    const context = {
      key,
      target: key.scope,
      objectId: '33333333-3333-8333-8333-333333333333',
      kind: assistantJobKeyKind,
      schemaVersion: 1,
      revision: 1,
      previousCheckpoint: null,
    };
    const envelope = dataEnvelopeSchema.parse({
      format: 'visomi.data',
      version: 2,
      algorithm: 'A256GCM',
      context,
      nonce: 'A'.repeat(16),
      ciphertext: 'A'.repeat(22),
    });
    const job = syncStateUnit(envelope);
    const deleted = { ...job, revision: 2, envelope: null };

    expect(permitsJobKeys('personal', [job])).toBe(true);
    expect(permitsJobKeys('family', [deleted])).toBe(true);
    expect(permitsJobKeys('family', [job])).toBe(false);

    const wire = serializeDataEnvelope(envelope);
    const reference: BackupReference = {
      format: 'vault-object',
      version: 1,
      id: randomUUID(),
      digest: publicHash(wire),
      generation: 1,
    };
    const get = vi.fn(async () => wire);
    const adapter = new BackupPayloads({ get, put: vi.fn(), delete: vi.fn(), close: vi.fn() });

    await expect(adapter.read({ id, objectBackup: true }, reference, wire.length, true)).resolves.toEqual(envelope);

    await expect(adapter.read({ id, objectBackup: true }, reference, wire.length, false)).rejects.toMatchObject({
      status: 503,
    });

    await expect(adapter.read({ id, objectBackup: false }, envelope, wire.length, false)).rejects.toMatchObject({
      status: 409,
    });

    const push = {
      protocol: 2,
      operationId: createOperationId(crypto),
      head: { cursor: 0, checkpoint: null },
      writes: [{ expectedRevision: 0, envelope }],
    };

    expect(syncPushRequestSchema.safeParse(push).success).toBe(false);
    expect(
      syncPushRequestSchema.safeParse({
        ...push,
        writes: [{ expectedRevision: 0, envelope: { ...envelope, context: { ...context, kind: 'record' } } }],
      }).success,
    ).toBe(true);
    expect(dataEnvelopeSchema.safeParse({ ...envelope, context: { ...context, schemaVersion: 2 } }).success).toBe(
      false,
    );
    expect(dataEnvelopeSchema.safeParse({ ...envelope, context: { ...context, kind: 'unknown' } }).success).toBe(false);
  },
);
