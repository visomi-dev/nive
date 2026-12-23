import { z } from 'zod';
import {
  localEncryptionLimit,
  keyDomainId,
  VaultError,
  wrappedKeySchema,
  type EncryptionReservation,
  type KeyDomain,
  type WrappedKey,
} from '@visomi-stack/shared-db';

export const storedKeySchema = z.strictObject({
  id: z.string(),
  envelope: wrappedKeySchema,
  used: z.number().int().min(0).max(localEncryptionLimit),
  restored: z.literal(true).optional(),
});

export type StoredKey = z.infer<typeof storedKeySchema>;

export const bindingPrefix = (ownerId: string, key: Omit<KeyDomain, 'generation'>) =>
  keyDomainId(ownerId, { ...key, generation: 1 }).slice(0, -2);
export const wrapperId = ({ context }: WrappedKey) => keyDomainId(context.ownerId, context.key);
export const matchesWrapper = (value: unknown, envelope: WrappedKey) => {
  const row = storedKeySchema.safeParse(value);

  return (
    row.success && row.data.id === wrapperId(envelope) && JSON.stringify(row.data.envelope) === JSON.stringify(envelope)
  );
};

export function reserveKey(
  value: StoredKey | undefined,
  id: string,
  limit: number,
  writer?: EncryptionReservation,
): StoredKey {
  if (!Number.isInteger(limit) || limit < 1 || limit > localEncryptionLimit) {
    throw new VaultError('quota');
  }

  const parsed = storedKeySchema.safeParse(value);

  if (!parsed.success || parsed.data.id !== id) {
    throw new VaultError(writer && value === undefined ? 'writer-sync-required' : 'corrupt');
  }

  const { envelope, used, restored } = parsed.data;

  if (writer && (restored || used < writer.minimum)) {
    throw new VaultError('writer-sync-required');
  }

  if (restored || used >= limit) {
    throw new VaultError('quota');
  }

  return { id, envelope, used: used + 1 };
}

export function reconcileKey(value: StoredKey | undefined, id: string, minimum: number): StoredKey {
  const parsed = storedKeySchema.safeParse(value);

  if (!parsed.success || parsed.data.id !== id) {
    throw new VaultError(value === undefined ? 'recovery-required' : 'corrupt');
  }

  const retained = parsed.data.restored ? 0 : parsed.data.used;
  const used = Math.min(localEncryptionLimit, Math.max(retained, minimum));

  return { id, envelope: parsed.data.envelope, used };
}
