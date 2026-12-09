import { z } from 'zod';

import {
  CryptoContractError,
  dataAad,
  dataEnvelopeSchema,
  encodedBytes,
  serializeDataEnvelope,
  type CryptoScope,
  type DataEnvelope,
  type KeyDomain,
} from './crypto-contract';
import { deviceActionSchema } from './device-contract';
import { operationIdSchema } from './operations';

export const syncProtocol = { supported: [1], minimum: 1 } as const;

const protocolVersionSchema = z.number().int().positive();

export const syncProtocolOfferSchema = z.array(protocolVersionSchema).min(1).max(16);
export const syncProtocolSelectionSchema = z.object({ protocol: protocolVersionSchema });

export function selectSyncProtocol<Version extends number>(
  offered: readonly number[],
  { supported, minimum }: { supported: readonly Version[]; minimum: number },
): Version | undefined {
  let selected: Version | undefined;

  for (const version of supported) {
    if (version >= minimum && offered.includes(version) && (selected === undefined || version > selected)) {
      selected = version;
    }
  }

  return selected;
}

export const syncHeadSchema = z
  .strictObject({ cursor: z.number().int().min(0).max(2_147_483_647), checkpoint: encodedBytes(32).nullable() })
  .refine((value) => (value.cursor === 0) === (value.checkpoint === null));
export type SyncHead = z.infer<typeof syncHeadSchema>;
export type SyncPin = SyncHead & { generation: number; epoch: number };

const syncReadFields = z.strictObject({
  head: syncHeadSchema,
  limit: z.number().int().min(1).max(100).default(25),
  authorization: deviceActionSchema.optional(),
});

export const syncReadSchema = z.union([
  syncReadFields.extend({ protocol: protocolVersionSchema }),
  syncReadFields.extend({ protocols: syncProtocolOfferSchema }),
]);

/** Distinguishes a pull from a write and binds the existing signed sync action to the verified session. */
export function syncReadBody(
  input: ({ protocol: number } | { protocols: readonly number[] }) & { head: SyncHead; limit: number },
  csrf: string,
) {
  const offer = 'protocols' in input ? input.protocols : input.protocol;

  return ['pull', offer, input.head.cursor, input.head.checkpoint, input.limit, csrf];
}

/** Bind a notification subscription to its session using the existing signed sync action. */
export function syncWatchBody(csrf: string) {
  return ['watch', 1, csrf];
}
export const syncWriteSchema = z.strictObject({
  protocol: z.literal(1),
  operationId: operationIdSchema,
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  head: syncHeadSchema,
  envelope: dataEnvelopeSchema,
  authorization: deviceActionSchema,
});
export const syncPushRequestSchema = syncWriteSchema.extend({
  protocol: protocolVersionSchema,
  protocols: syncProtocolOfferSchema.optional(),
});
export const syncPushReceiptSchema = syncHeadSchema.safeExtend({ protocol: z.literal(1) });

/** Authorization and idempotency hash the same ordered body for both legacy and negotiated writes. */
export function syncWriteBody({
  protocol,
  operationId,
  expectedRevision,
  head,
  envelope,
}: Omit<z.infer<typeof syncPushRequestSchema>, 'authorization' | 'protocols'>) {
  return { protocol, operationId, expectedRevision, head, envelope };
}

export const syncEventSchema = z.strictObject({
  cursor: z.number().int().positive().max(2_147_483_647),
  checkpoint: encodedBytes(32),
  previousCheckpoint: encodedBytes(32).nullable(),
  envelope: dataEnvelopeSchema,
});
export type SyncEvent = z.infer<typeof syncEventSchema>;
export const syncPageSchema = z.strictObject({
  protocol: z.literal(1),
  generation: z.number().int().positive(),
  epoch: z.number().int().positive(),
  phase: z.enum(['ready', 'rotating']),
  head: syncHeadSchema,
  events: z.array(syncEventSchema).max(100),
  more: z.boolean(),
});
export type SyncPage = z.infer<typeof syncPageSchema>;

/** Hash input only. Runtime adapters supply SHA-256; an unkeyed hash alone is not authenticity. */
export function syncCheckpointMessage(cursor: number, previous: string | null, envelope: DataEnvelope): string {
  return JSON.stringify(['visomi.sync-checkpoint', 1, cursor, previous, serializeDataEnvelope(envelope)]);
}

/** SHA-256 over the UTF-8 message, returned as unpadded base64url. */
export type SyncCheckpointDigest = (message: string) => Promise<string>;

/** Verify one page against its trusted pin. The caller owns pagination and commits verified events. */
export async function verifySyncPage(
  raw: unknown,
  {
    pin,
    key,
    target,
    minimumEpoch,
    digest,
    authenticate,
  }: {
    pin: SyncPin;
    key: KeyDomain;
    target: CryptoScope;
    minimumEpoch: number;
    digest: SyncCheckpointDigest;
    authenticate: (envelope: DataEnvelope) => Promise<void>;
  },
): Promise<{ page: SyncPage; next: SyncPin }> {
  const result = syncPageSchema.safeParse(raw);

  if (!result.success) {
    throw new CryptoContractError('malformed');
  }

  const page = result.data;

  if (
    page.generation < Math.max(pin.generation, key.generation) ||
    page.epoch < Math.max(pin.epoch, minimumEpoch) ||
    page.head.cursor < pin.cursor
  ) {
    throw new CryptoContractError('context-mismatch');
  }

  let { cursor, checkpoint } = pin;

  for (const event of page.events) {
    const context = event.envelope.context;

    if (
      event.cursor !== cursor + 1 ||
      event.previousCheckpoint !== checkpoint ||
      context.previousCheckpoint !== checkpoint ||
      context.key.generation > page.generation
    ) {
      throw new CryptoContractError('context-mismatch');
    }

    const expected = { ...context, key: { ...key, generation: context.key.generation }, target };

    if (dataAad(expected) !== dataAad(context)) {
      throw new CryptoContractError('context-mismatch');
    }

    const computed = await digest(syncCheckpointMessage(event.cursor, checkpoint, event.envelope));

    if (computed !== event.checkpoint) {
      throw new CryptoContractError('integrity-failure');
    }

    // An unkeyed checkpoint does not authenticate ciphertext. The caller supplies the generation's AEAD verifier.
    await authenticate(event.envelope);

    cursor = event.cursor;
    checkpoint = event.checkpoint;
  }

  requirePageComplete(page, cursor, checkpoint);

  return { page, next: { cursor, checkpoint, generation: page.generation, epoch: page.epoch } };
}

function requirePageComplete(page: SyncPage, cursor: number, checkpoint: SyncHead['checkpoint']): void {
  if (
    cursor > page.head.cursor ||
    page.more !== cursor < page.head.cursor ||
    (!page.more && checkpoint !== page.head.checkpoint) ||
    (page.more && page.events.length === 0)
  ) {
    throw new CryptoContractError('context-mismatch');
  }
}
