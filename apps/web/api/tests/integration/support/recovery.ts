import { randomBytes } from 'node:crypto';

import { recoveryCopySchema, type MembershipRecord, type RecoveryCopy } from '@visomi-stack/shared-db';

import { origin } from './persistence';

export function recoveryCopyFixture(record: MembershipRecord, signing: string): RecoveryCopy {
  const { change, signer, epoch } = record.payload;

  if (change.kind !== 'approve') {
    throw new Error('Synthetic recovery copy needs an approval');
  }

  return recoveryCopySchema.parse({
    format: 'visomi.vault-recovery-copy',
    version: 1,
    origin,
    recipient: change.delivery.binding,
    signer: { deviceId: signer, signing },
    membership: { epoch, checkpoint: record.next },
    identityBytes: 16,
    salt: randomBytes(16).toString('base64url'),
    nonce: randomBytes(12).toString('base64url'),
    ciphertext: randomBytes(32).toString('base64url'),
  } satisfies RecoveryCopy);
}
