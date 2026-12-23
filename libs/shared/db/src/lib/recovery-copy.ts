import { z } from 'zod';

import { canonicalBase64url, encodedBytes } from './crypto-contract';
import { deliveryBindingSchema, deviceDeliveryLabel, signingPinSchema } from './device-contract';
import { membershipPinSchema, membershipRecordSchema } from './membership';

export const recoveryCopySchema = z
  .strictObject({
    format: z.literal('visomi.vault-recovery-copy'),
    version: z.literal(1),
    origin: z.url().max(256),
    recipient: deliveryBindingSchema,
    signer: signingPinSchema.omit({ membership: true }),
    membership: membershipPinSchema,
    identityBytes: z.number().int().min(1).max(8192),
    salt: encodedBytes(16),
    nonce: encodedBytes(12),
    ciphertext: z.string().min(23).max(10_944).refine(canonicalBase64url),
  })
  .refine(({ identityBytes, ciphertext }) => ciphertext.length === Math.ceil(((identityBytes + 16) * 8) / 6));

export type RecoveryCopy = z.infer<typeof recoveryCopySchema>;

export const recoveryCopiesSchema = z.strictObject({ copies: z.array(recoveryCopySchema).max(64) });

export const recoveryApprovalSchema = membershipRecordSchema.extend({ recoveryCopy: recoveryCopySchema.optional() });

export function recoveryCopyAad(copy: Omit<RecoveryCopy, 'ciphertext'>): string {
  return JSON.stringify([
    copy.format,
    copy.version,
    copy.origin,
    deviceDeliveryLabel(copy.recipient),
    copy.signer.deviceId,
    copy.signer.signing,
    copy.membership.epoch,
    copy.membership.checkpoint,
    copy.identityBytes,
    copy.salt,
    copy.nonce,
  ]);
}
