import {
  VaultError,
  deviceChallengeSchema,
  keyDomainId,
  type KeyDomain,
  type DeviceProof,
} from '@visomi-stack/shared-db';
import type { DeviceCustody } from '@visomi-stack/web-frontend-db';

import type { DatabaseHttp } from '../shared/db/http';

export async function requestPairingProof(
  api: Pick<DatabaseHttp, 'vault'>,
  path: string,
  custody: DeviceCustody,
  {
    ownerId,
    deviceId,
    keys,
    key,
    backed,
    abortSignal,
  }: {
    ownerId: string;
    deviceId: string;
    keys: Awaited<ReturnType<DeviceCustody['publicKeys']>>;
    key: KeyDomain;
    backed: boolean;
    abortSignal: AbortSignal;
  },
) {
  const raw = await api.vault(`${path}/devices/request`, { deviceId, keys }, abortSignal, 'POST', {
    waitIfLimited: true,
  });
  const challenge = deviceChallengeSchema.parse(raw);

  const keyDomainMismatch = keyDomainId(ownerId, challenge.key) !== keyDomainId(ownerId, key);
  const checkTarget = !keyDomainMismatch && backed;
  const wrongTarget = checkTarget && (challenge.ownerId !== ownerId || challenge.deviceId !== deviceId);

  if (keyDomainMismatch || wrongTarget) {
    throw new VaultError('corrupt');
  }

  const signed = await custody.prove(challenge);

  return signed;
}

export function refreshPairingProof(
  proof: DeviceProof,
  backed: boolean,
  recovering: boolean,
  enrolled: boolean,
): boolean {
  return (
    (backed && !recovering) || (!enrolled && recovering) || (!enrolled && Date.parse(proof.expiresAt) <= Date.now())
  );
}
