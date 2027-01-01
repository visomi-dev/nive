import * as contracts from '@visomi-stack/shared-db';

import * as runtime from '../../src/index';
import * as storage from '../../src/storage';

async function signFixturePull(
  { binding, custody, csrf }: { binding: contracts.WrappingContext; custody: runtime.DeviceCustody; csrf: string },
  head: contracts.SyncHead,
  epoch: number,
  signedState = false,
) {
  const body = { protocol: 2, head, limit: 25, ...(signedState && { signedState: true as const }) };
  const bodyHash = await runtime.webCryptoDigest(crypto)(JSON.stringify(contracts.syncReadBody(body, csrf)));
  const authorization = await custody.sign({
    key: binding.key,
    target: binding.key.scope,
    deviceId: binding.deviceId,
    operationId: contracts.createOperationId(crypto),
    epoch,
    action: 'sync',
    bodyHash,
  });

  return { ...body, authorization };
}

Object.assign(globalThis, { modules: { api: { ...runtime, ...storage }, contracts, signFixturePull } });
