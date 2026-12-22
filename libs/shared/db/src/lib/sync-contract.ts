import { z } from 'zod';

import {
  CryptoContractError,
  dataAad,
  dataEnvelopeSchema,
  encodedBytes,
  protocolIdSchema,
  serializeDataEnvelope,
  type CryptoScope,
  type DataEnvelope,
  type KeyDomain,
} from './crypto-contract';
import { deviceActionMessage, deviceActionSchema } from './device-contract';
import type { MembershipCrypto, MembershipHead, MembershipRecord } from './membership';
import { operationIdSchema } from './operations';
import { keyDomainId } from './vault-contract';

export const syncProtocol = { supported: [1, 2], minimum: 1 } as const;
export const maxSyncBatchWrites = 64;
// Leave room for request metadata within the vault router's 2 MiB limit.
export const maxSyncBatchBytes = 2_000_000;
export const syncNonceBudgetExhausted = 'nonce_budget_exhausted';
// Four rounds of 16 members, with up to 4s each for PUT and GET, plus publication time.
export const syncBatchPushTimeoutMs = 45_000;

/** Only classify responses to a push. Ambiguous failures keep the original outbox entry retryable. */
export function isTerminalSyncBatchRejection(status: number): boolean {
  return status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status);
}

export class SyncBatchRejected extends Error {
  constructor(override readonly cause: unknown) {
    super('sync_batch_rejected', { cause });
  }
}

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

const syncCapacitySchema = z.strictObject({
  count: z.number().int().nonnegative(),
  bytes: z.number().int().positive(),
});

export type SyncCapacity = z.infer<typeof syncCapacitySchema>;

const syncReadFields = z.strictObject({
  head: syncHeadSchema,
  limit: z.number().int().min(1).max(100).default(25),
  authorization: deviceActionSchema.optional(),
  writerState: z.literal(true).optional(),
  signedState: z.literal(true).optional(),
  capacity: syncCapacitySchema.optional(),
});

export const syncReadSchema = z.union([
  syncReadFields.extend({ protocol: protocolVersionSchema }),
  syncReadFields.extend({ protocols: syncProtocolOfferSchema }),
]);

/** Distinguishes a pull from a write and binds the existing signed sync action to the verified session. */
export function syncReadBody(
  input: ({ protocol: number } | { protocols: readonly number[] }) & {
    head: SyncHead;
    limit: number;
    writerState?: true;
    signedState?: true;
    capacity?: SyncCapacity;
  },
  csrf: string,
) {
  const offer = 'protocols' in input ? input.protocols : input.protocol;

  const body = ['pull', offer, input.head.cursor, input.head.checkpoint, input.limit, csrf];

  if (input.writerState) {
    body.push('writer-state');
  }

  if (input.signedState) {
    body.push('signed-state');
  }

  if (input.capacity) {
    body.push('capacity', input.capacity.count, input.capacity.bytes);
  }

  return body;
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
const singlePushRequest = syncWriteSchema.extend({
  protocol: protocolVersionSchema,
  protocols: syncProtocolOfferSchema.optional(),
  authorization: deviceActionSchema.optional(),
});
const batchFields = z.strictObject({
  protocol: z.literal(2),
  operationId: operationIdSchema,
  head: syncHeadSchema,
  writes: z
    .array(syncWriteSchema.pick({ expectedRevision: true, envelope: true }))
    .min(1)
    .max(maxSyncBatchWrites)
    .refine((writes) => new Set(writes.map(({ envelope }) => envelope.context.objectId)).size === writes.length)
    .refine(
      (writes) =>
        writes.reduce((bytes, { envelope }) => bytes + JSON.stringify(envelope).length, 0) <= maxSyncBatchBytes,
    ),
});

export const syncBatchSchema = batchFields.extend({ authorization: deviceActionSchema });
export const syncPendingWriteSchema = z.discriminatedUnion('protocol', [syncWriteSchema, syncBatchSchema]);
export const syncPushRequestSchema = z.union([
  singlePushRequest,
  batchFields.extend({ protocols: syncProtocolOfferSchema.optional(), authorization: deviceActionSchema.optional() }),
]);
const syncVersion = z.union([z.literal(1), z.literal(2)]);

export const syncPushReceiptSchema = syncHeadSchema.safeExtend({ protocol: syncVersion });

export type SyncWrite = z.infer<typeof syncWriteSchema>;
export type SyncBatch = z.infer<typeof syncBatchSchema>;
export type SyncWriteMember = Pick<SyncWrite, 'expectedRevision' | 'envelope'>;

export function syncWriteMembers(value: SyncWriteMember | Pick<SyncBatch, 'writes'>): readonly SyncWriteMember[] {
  return 'writes' in value ? value.writes : [value];
}

/** Authorization and idempotency use the same ordered body for v1 writes. */
export function syncWriteBody({
  protocol,
  operationId,
  expectedRevision,
  head,
  envelope,
}: Omit<z.infer<typeof singlePushRequest>, 'authorization' | 'protocols'>) {
  return { protocol, operationId, expectedRevision, head, envelope };
}

export function syncBatchBody({ protocol, operationId, head, writes }: Omit<SyncBatch, 'authorization'>) {
  return [
    'visomi.sync-batch',
    protocol,
    operationId,
    head.cursor,
    head.checkpoint,
    writes.map(({ expectedRevision, envelope }) => [expectedRevision, serializeDataEnvelope(envelope)]),
  ];
}

export const syncEventSchema = z.strictObject({
  cursor: z.number().int().positive().max(2_147_483_647),
  checkpoint: encodedBytes(32),
  previousCheckpoint: encodedBytes(32).nullable(),
  envelope: dataEnvelopeSchema,
});
export type SyncEvent = z.infer<typeof syncEventSchema>;
export const syncPageSchema = z.strictObject({
  protocol: syncVersion,
  generation: z.number().int().positive(),
  epoch: z.number().int().positive(),
  phase: z.enum(['ready', 'rotating']),
  head: syncHeadSchema,
  events: z.array(syncEventSchema).max(100),
  more: z.boolean(),
  writerAccepted: z.number().int().nonnegative().max(2_147_483_647).optional(),
  checkpointRequested: z.literal(true).optional(),
});
export type SyncPage = z.infer<typeof syncPageSchema>;

/** Hash input only. Runtime adapters supply SHA-256; an unkeyed hash alone is not authenticity. */
export function syncCheckpointMessage(cursor: number, previous: string | null, envelope: DataEnvelope): string {
  return JSON.stringify(['visomi.sync-checkpoint', 1, cursor, previous, serializeDataEnvelope(envelope)]);
}

/** SHA-256 over the UTF-8 message, returned as unpadded base64url. */
export type SyncCheckpointDigest = (message: string) => Promise<string>;

const stateRevision = z.number().int().min(1).max(2_147_483_647);

export const syncStateUnitSchema = z.strictObject({
  objectId: protocolIdSchema,
  revision: stateRevision,
  generation: stateRevision,
  envelope: dataEnvelopeSchema.nullable(),
});
export const syncStateUnitsSchema = z.array(syncStateUnitSchema).max(10_000);
export type SyncStateUnit = z.infer<typeof syncStateUnitSchema>;

export const syncStateProofSchema = z.strictObject({
  head: syncHeadSchema.refine(({ cursor }) => cursor > 0),
  membershipCheckpoint: encodedBytes(32),
  stateDigest: encodedBytes(32),
  authorization: deviceActionSchema,
});
export type SyncStateProof = z.infer<typeof syncStateProofSchema>;
export const syncRecoverySchema = z.strictObject({
  protocol: syncVersion,
  floor: syncHeadSchema,
  proof: syncStateProofSchema,
  units: syncStateUnitsSchema,
});
export type SyncRecovery = z.infer<typeof syncRecoverySchema>;
export type SyncStateMembership = { head: MembershipHead; records: readonly MembershipRecord[] };

/** Canonical body of the durable device action. Its timestamp is checked only on publication. */
export function syncStateBody({ head, membershipCheckpoint, stateDigest }: Omit<SyncStateProof, 'authorization'>) {
  return ['visomi.sync-state', 1, head.cursor, head.checkpoint, membershipCheckpoint, stateDigest];
}

export function syncStateUnit(envelope: DataEnvelope): SyncStateUnit {
  const { objectId, revision, key, kind } = envelope.context;

  return { objectId, revision, generation: key.generation, envelope: kind === 'tombstone' ? null : envelope };
}

/** Validate the projection and hash its complete, strictly ordered state. A null envelope is a tombstone fence. */
export function syncStateDigest(
  units: readonly SyncStateUnit[],
  head: SyncHead,
  key: KeyDomain,
  target: CryptoScope,
  digest: SyncCheckpointDigest,
): Promise<string> {
  let previous = '';
  let revisions = 0;
  let bytes = 0;

  if (units.length > 10_000) {
    throw new CryptoContractError('quota-exceeded');
  }

  const entries = units.map(({ objectId, revision, generation, envelope }) => {
    const context = envelope?.context;
    const badEnvelope =
      context &&
      (context.kind === 'tombstone' ||
        context.objectId !== objectId ||
        context.revision !== revision ||
        context.key.generation !== generation ||
        dataAad(context) !== dataAad({ ...context, key: { ...key, generation }, target }));

    if (objectId <= previous || generation > key.generation || badEnvelope) {
      throw new CryptoContractError('context-mismatch');
    }

    const wire = envelope && serializeDataEnvelope(envelope);

    bytes += wire?.length ?? 0;
    revisions += revision;
    previous = objectId;

    if (bytes > 67_108_864) {
      throw new CryptoContractError('quota-exceeded');
    }

    return [objectId, revision, generation, wire];
  });

  if (head.cursor === 0 || revisions !== head.cursor) {
    throw new CryptoContractError('context-mismatch');
  }

  return digest(JSON.stringify(entries));
}

function stateSignerAt(records: readonly MembershipRecord[], deviceId: string, epoch: number) {
  for (let index = epoch - 1; index >= 0; index--) {
    const change = records[index]?.payload.change;

    if (change?.kind === 'revoke' && change.deviceIds.includes(deviceId)) {
      return;
    }

    if ((change?.kind === 'bootstrap' || change?.kind === 'approve') && change.proof.deviceId === deviceId) {
      return change;
    }
  }

  return undefined;
}

function recoveryEnrolled({ head, records }: SyncStateMembership, deviceId: string | undefined): boolean {
  if (!deviceId || head.members.get(deviceId)?.memberKind !== 'device') {
    return false;
  }

  return records.some(
    ({ payload }) =>
      payload.change.kind === 'approve' &&
      payload.change.proof.deviceId === deviceId &&
      stateSignerAt(records, payload.signer, payload.epoch - 1)?.memberKind === 'recovery',
  );
}

/** Membership must already be replayed against an independently trusted membership pin. */
export async function verifySyncStateProof(
  proof: SyncStateProof,
  {
    membership,
    key,
    target,
    crypto,
    recoveryDeviceId,
  }: {
    membership: SyncStateMembership;
    key: KeyDomain;
    target: CryptoScope;
    crypto: MembershipCrypto;
    recoveryDeviceId?: string;
  },
): Promise<void> {
  const { authorization } = proof;
  const { epoch, deviceId, key: signerKey } = authorization;
  const { head, records } = membership;
  const anchor = records[epoch - 1];
  const signer = stateSignerAt(records, deviceId, epoch);
  const current = signerKey.generation === key.generation;
  const eligible = current
    ? head.members.get(deviceId)?.memberKind === 'device'
    : signerKey.generation < key.generation && recoveryEnrolled(membership, recoveryDeviceId);
  const message = deviceActionMessage(authorization);

  if (
    epoch > head.pin.epoch ||
    keyDomainId(head.ownerId, head.key) !== keyDomainId(head.ownerId, key) ||
    anchor?.next !== proof.membershipCheckpoint ||
    anchor.payload.key.generation !== signerKey.generation ||
    signer?.memberKind !== 'device' ||
    !eligible ||
    deviceActionMessage({ ...authorization, key: { ...key, generation: signerKey.generation }, target }) !== message
  ) {
    throw new CryptoContractError('context-mismatch');
  }

  const bodyHash = await crypto.digest(JSON.stringify(syncStateBody(proof)));
  const signatureValid = await crypto.verify(signer.proof.keys.signing, authorization.signature, message);

  if (authorization.bodyHash !== bodyHash || !signatureValid) {
    throw new CryptoContractError('integrity-failure');
  }
}

export async function verifySyncRecovery(
  raw: unknown,
  options: Parameters<typeof verifySyncStateProof>[1] & {
    pin: SyncPin;
    authenticate: (envelope: DataEnvelope) => Promise<void>;
  },
): Promise<SyncRecovery> {
  const parsed = syncRecoverySchema.safeParse(raw);

  if (!parsed.success) {
    throw new CryptoContractError('malformed');
  }

  const { floor, proof, units } = parsed.data;
  const { pin, key, target, crypto, membership } = options;

  if (
    floor.cursor <= pin.cursor ||
    proof.head.cursor < floor.cursor ||
    (proof.head.cursor === floor.cursor && proof.head.checkpoint !== floor.checkpoint) ||
    key.generation < pin.generation ||
    membership.head.pin.epoch < pin.epoch
  ) {
    throw new CryptoContractError('context-mismatch');
  }

  await verifySyncStateProof(proof, options);

  const digest = await syncStateDigest(units, proof.head, proof.authorization.key, target, crypto.digest);

  if (digest !== proof.stateDigest) {
    throw new CryptoContractError('integrity-failure');
  }

  for (const { envelope } of units) {
    if (envelope) {
      await options.authenticate(envelope);
    }
  }

  return parsed.data;
}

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
