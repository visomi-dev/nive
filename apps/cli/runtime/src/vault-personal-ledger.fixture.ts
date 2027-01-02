import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assistantJobKeyReaderOffer,
  syncCheckpointMessage,
  syncPendingWriteSchema,
  syncReadBody,
  syncReadSchema,
  syncWriteMembers,
  vaultLocalKey,
  type DataEnvelope,
  type MembershipHead,
  type SyncEvent,
} from '@visomi-stack/shared-db';
import type { PendingWrite } from '@visomi-stack/web-frontend-db';
import { expect } from 'vitest';

import { VaultHttpError, type VaultHttp } from './vault-http';

export async function personalLedgerFixture({ household = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'nive-batch-'));
  const scope = { product: 'synthetic-example' as const, tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
  const head: MembershipHead = {
    ownerId: crypto.randomUUID(),
    key: { ...vaultLocalKey(scope), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const signal = new AbortController().signal;
  const events: SyncEvent[] = [];
  const requests: PendingWrite[] = [];
  let rejectSingle = false;
  const position = () => ({ cursor: events.length, checkpoint: events.at(-1)?.checkpoint ?? null });
  const append = (envelope: DataEnvelope) => {
    const before = position();
    const cursor = before.cursor + 1;

    expect(envelope.context.previousCheckpoint).toBe(before.checkpoint);
    const checkpoint = createHash('sha256')
      .update(syncCheckpointMessage(cursor, before.checkpoint, envelope))
      .digest('base64url');

    events.push({ cursor, checkpoint, previousCheckpoint: before.checkpoint, envelope });
  };
  const api = {
    ownerId: head.ownerId,
    origin: 'http://localhost:8080',
    csrf: 'synthetic-csrf',
    async request(path: string, _signal: AbortSignal, body: unknown) {
      if (path.endsWith('/sync/checkpoint')) {
        return;
      }

      if (path.endsWith('/sync/pull')) {
        const request = syncReadSchema.parse(body);

        expect(request).toMatchObject({ protocols: household ? [2] : [2, assistantJobKeyReaderOffer] });
        expect(request.authorization?.bodyHash).toBe(
          createHash('sha256')
            .update(JSON.stringify(syncReadBody(request, 'synthetic-csrf')))
            .digest('base64url'),
        );

        if (request.capacity && request.capacity.bytes * 2 > 64 * 1024 * 1024) {
          throw new VaultHttpError(413, 'quota_exceeded');
        }

        return {
          protocol: 2,
          generation: 1,
          epoch: 1,
          phase: 'ready',
          writerAccepted: events.length,
          more: false,
          head: position(),
          events: events.slice(request.head.cursor),
        };
      }

      expect(path).toMatch(/\/sync\/push$/);
      const { protocols, ...payload } = body as PendingWrite & { protocols?: number[] };
      const write = syncPendingWriteSchema.parse(payload);

      requests.push(write);

      if (rejectSingle && write.writes.length === 1) {
        throw new VaultHttpError(413, 'quota_exceeded');
      }

      if (write.protocol === 2) {
        expect(protocols).toEqual([2]);
      }

      for (const { envelope } of syncWriteMembers(write)) {
        append(envelope);
      }

      return { ...position(), protocol: write.protocol };
    },
  } as unknown as VaultHttp;

  return {
    directory,
    head,
    signal,
    api,
    requests,
    append,
    position,
    rejectSingleWrites: (value: boolean) => {
      rejectSingle = value;
    },
  };
}
