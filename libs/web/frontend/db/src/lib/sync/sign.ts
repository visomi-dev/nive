import {
  createOperationId,
  maxSyncBatchWrites,
  syncBatchBody,
  syncBatchSchema,
  syncCheckpointMessage,
  VaultError,
  type DataContext,
  type SyncWriteMember,
  syncWriteBody,
  syncWriteSchema,
  type DataEnvelope,
  type CryptoScope,
  type SyncHead,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import { encodeBytes } from '../crypto/cipher';
import { webCryptoDigest } from '../crypto/digest';
import type { DeviceCustody } from '../vault/device-custody';

export async function signSyncWrite(
  crypto: Crypto,
  binding: WrappingContext,
  custody: DeviceCustody,
  { cursor, checkpoint, epoch }: SyncHead & { epoch: number },
  { envelope, current }: { envelope: DataEnvelope; current: () => void },
) {
  const operationId = createOperationId(crypto);
  const body = syncWriteBody({
    protocol: 1,
    operationId,
    expectedRevision: envelope.context.revision - 1,
    head: { cursor, checkpoint },
    envelope,
  });
  const authorization = await signSyncRequest(
    { crypto, binding, custody, target: envelope.context.target },
    epoch,
    body,
    current,
    operationId,
  );

  return syncWriteSchema.parse({ ...body, authorization });
}

async function signSyncBatch(
  crypto: Crypto,
  binding: WrappingContext,
  custody: DeviceCustody,
  { cursor, checkpoint, epoch }: SyncHead & { epoch: number },
  { writes, current, householdBlocks }: { writes: SyncWriteMember[]; current: () => void; householdBlocks: boolean },
) {
  const operationId = createOperationId(crypto);
  const body = {
    protocol: 2 as const,
    operationId,
    head: { cursor, checkpoint },
    writes,
    ...(householdBlocks && { householdBlocks: true as const }),
  };
  const authorization = await signSyncRequest(
    { crypto, binding, custody, target: binding.key.scope },
    epoch,
    syncBatchBody(body),
    current,
    operationId,
  );

  return syncBatchSchema.parse({ ...body, authorization });
}

export type SyncObjectWrite = { objectId: string; text: string; expectedRevision: number; kind?: 'tombstone' };

export async function prepareSyncWrites(
  {
    crypto,
    binding,
    custody,
    pin,
    current,
  }: {
    crypto: Crypto;
    binding: WrappingContext;
    custody: DeviceCustody;
    pin: SyncHead & { epoch: number };
    current: () => void;
  },
  objects: readonly SyncObjectWrite[],
  seal: (context: DataContext, text: string) => Promise<DataEnvelope>,
  householdBlocks = false,
) {
  if (
    objects.length < 1 ||
    objects.length > maxSyncBatchWrites ||
    new Set(objects.map(({ objectId }) => objectId)).size !== objects.length
  ) {
    throw new VaultError('corrupt');
  }

  const batch = householdBlocks || objects.length > 1;
  let { cursor, checkpoint } = pin;
  const digest = webCryptoDigest(crypto);
  const writes: SyncWriteMember[] = [];

  for (const { objectId, text, expectedRevision, kind = 'record' } of objects) {
    current();
    const envelope = await seal(
      {
        key: binding.key,
        target: binding.key.scope,
        objectId,
        schemaVersion: 1,
        revision: expectedRevision + 1,
        kind,
        previousCheckpoint: checkpoint,
      },
      text,
    );

    writes.push({ expectedRevision, envelope });

    if (batch) {
      const message = syncCheckpointMessage(++cursor, checkpoint, envelope);
      const next = await digest(message);

      checkpoint = next;
    }
  }

  if (!batch) {
    return signSyncWrite(crypto, binding, custody, pin, { envelope: writes[0].envelope, current });
  }

  return signSyncBatch(crypto, binding, custody, pin, { writes, current, householdBlocks });
}

export async function signSyncRequest(
  {
    crypto,
    binding,
    custody,
    target = binding.key.scope,
  }: {
    crypto: Crypto;
    binding: WrappingContext;
    custody: Pick<DeviceCustody, 'sign'>;
    target?: CryptoScope;
  },
  epoch: number,
  body: unknown,
  current: () => void,
  operationId = createOperationId(crypto),
) {
  const bodyHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body)));

  current();
  const proof = await custody.sign({
    key: binding.key,
    target,
    deviceId: binding.deviceId,
    epoch,
    operationId,
    action: 'sync',
    bodyHash: encodeBytes(new Uint8Array(bodyHash)),
  });

  current();

  return proof;
}
