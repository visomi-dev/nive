import { describe, expect, it } from 'vitest';

import vector from '../../fixtures/crypto-v1.json';
import niveVector from '../../fixtures/crypto-nive-v1.json';

import { dataEnvelopeSchema, serializeDataEnvelope } from './crypto-contract';
import {
  assistantJobKeyReaderOffer,
  reportedJobKeyReaderVersion,
  maxSyncBatchWrites,
  syncBatchBody,
  syncCheckpointMessage,
  syncProtocolOfferSchema,
  syncPushRequestSchema,
  syncReadBody,
  syncReadSchema,
  verifySyncPage,
} from './sync-contract';

describe('sync protocol selection', () => {
  it('recognizes only the assigned reader offer and signs it in place', () => {
    const head = { cursor: 0, checkpoint: null };
    const read = (protocols: number[]) => syncReadSchema.parse({ head, protocols });
    const supported = read([2, assistantJobKeyReaderOffer]);

    expect(reportedJobKeyReaderVersion(supported)).toBe(1);
    expect(syncReadBody(supported, 'synthetic-csrf')).toEqual(['pull', [2, 1001], 0, null, 25, 'synthetic-csrf']);
    expect(reportedJobKeyReaderVersion(read([2, 1000, 1002]))).toBeNull();
    expect(reportedJobKeyReaderVersion(syncReadSchema.parse({ head, protocol: 2 }))).toBeNull();
    expect(syncReadSchema.safeParse({ head, protocols: [2], readerVersion: 1 }).success).toBe(false);
  });

  it.each(
    [undefined, null, '1', [], [0], [1.5], ['1'], Array.from({ length: 17 }, () => 1)].map((offer) => ({ offer })),
  )('rejects the malformed offer $offer', ({ offer }) => {
    expect(syncProtocolOfferSchema.safeParse(offer).success).toBe(false);
  });
});

async function digest(message: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message));

  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

describe.each([vector.data, niveVector.data])('sync batch contract for $context.key.product', (fixture) => {
  const envelope = dataEnvelopeSchema.parse(fixture);
  const member = (index: number) => ({
    expectedRevision: 0,
    envelope: {
      ...envelope,
      context: { ...envelope.context, objectId: `33333333-3333-4333-8333-${index.toString().padStart(12, '0')}` },
    },
  });
  const body = {
    protocol: 2 as const,
    operationId: '33333333-3333-7333-8333-333333333333',
    head: { cursor: 0, checkpoint: null },
    writes: [member(0), member(1)],
  };

  it('bounds the write count and bytes and rejects repeated objects', () => {
    const valid = Array.from({ length: maxSyncBatchWrites }, (_, i) => member(i));

    expect(syncPushRequestSchema.safeParse({ ...body, writes: valid }).success).toBe(true);
    expect(syncPushRequestSchema.safeParse({ ...body, writes: [member(0)] }).success).toBe(true);
    expect(syncPushRequestSchema.safeParse({ ...body, writes: [] }).success).toBe(false);
    expect(syncPushRequestSchema.safeParse({ ...body, writes: [...valid, member(valid.length)] }).success).toBe(false);
    expect(syncPushRequestSchema.safeParse({ ...body, writes: [member(0), member(0)] }).success).toBe(false);

    const invalid = { ...envelope, ciphertext: '!'.repeat(22) };

    expect(syncPushRequestSchema.safeParse({ ...body, writes: [{ ...member(0), envelope: invalid }] }).success).toBe(
      false,
    );

    const large = body.writes.map((write) => ({
      ...write,
      envelope: { ...write.envelope, ciphertext: 'A'.repeat(1_000_000) },
    }));

    expect(syncPushRequestSchema.safeParse({ ...body, writes: [large[0]] }).success).toBe(true);
    expect(syncPushRequestSchema.safeParse({ ...body, writes: large }).success).toBe(false);
  });

  it('binds the ordered members to a distinct canonical signing body', () => {
    const { nonce, ...fields } = body.writes[0].envelope;
    const reordered = [{ envelope: { nonce, ...fields }, expectedRevision: 0 }, body.writes[1]];

    expect(syncBatchBody(body)).toEqual([
      'visomi.sync-batch',
      2,
      body.operationId,
      0,
      null,
      body.writes.map((write) => [0, serializeDataEnvelope(write.envelope)]),
    ]);
    expect(syncBatchBody({ ...body, writes: reordered })).toEqual(syncBatchBody(body));
    expect(syncBatchBody({ ...body, writes: reordered.reverse() })).not.toEqual(syncBatchBody(body));
  });

  it('verifies the existing event chain across adjacent batch members', async () => {
    const first = await digest(syncCheckpointMessage(1, null, body.writes[0].envelope));
    const second = {
      ...body.writes[1].envelope,
      context: { ...body.writes[1].envelope.context, previousCheckpoint: first },
    };
    const final = await digest(syncCheckpointMessage(2, first, second));
    const firstEvent = { cursor: 1, previousCheckpoint: null, checkpoint: first, envelope: body.writes[0].envelope };
    const secondEvent = { cursor: 2, previousCheckpoint: first, checkpoint: final, envelope: second };
    const page = {
      protocol: 2,
      generation: 1,
      epoch: 1,
      phase: 'ready',
      more: false,
      head: { cursor: 2, checkpoint: final },
      events: [firstEvent, secondEvent],
    };
    const options = {
      pin: { ...body.head, epoch: 1, generation: 1 },
      key: envelope.context.key,
      target: envelope.context.target,
      minimumEpoch: 1,
      digest,
      authenticate: async () => undefined,
    };

    await expect(verifySyncPage(page, options)).resolves.toMatchObject({ next: page.head });

    await expect(
      verifySyncPage(
        {
          ...page,
          events: [firstEvent, { ...secondEvent, envelope: body.writes[1].envelope }],
        },
        options,
      ),
    ).rejects.toMatchObject({ code: 'context-mismatch' });
  });
});
