import {
  createOperationId,
  syncWriteBody,
  syncWriteSchema,
  type DataEnvelope,
  type CryptoScope,
  type SyncHead,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import { encodeBytes } from '../crypto/cipher';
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
