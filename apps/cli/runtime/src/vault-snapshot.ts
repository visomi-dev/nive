import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';

import {
  dataEnvelopeSchema,
  deviceProofSchema,
  membershipPinSchema,
  membershipRecordSchema,
  recoveryCopySchema,
  signingPinSchema,
  syncHeadSchema,
  syncStateUnitSchema,
  VaultError,
  wrappedKeySchema,
  wrappingContextSchema,
} from '@visomi-stack/shared-db';
import { z } from 'zod';

import { isPrivateFile } from './private-path';
import { persistedRuntimeOutbox } from './vault-outbox';

export const pinSchema = syncHeadSchema.extend({
  generation: z.number().int().positive(),
  epoch: z.number().int().positive(),
});

export const enrollment = z.strictObject({
  binding: wrappingContextSchema,
  anchor: membershipPinSchema,
  initializing: z
    .strictObject({
      primary: membershipRecordSchema,
      recovery: membershipRecordSchema,
      recoveryCopy: recoveryCopySchema.optional(),
    })
    .optional(),
  joining: z.strictObject({ proof: deviceProofSchema, signer: signingPinSchema, r2: z.string() }).optional(),
});
export const objectFence = syncStateUnitSchema.extend({ envelope: z.null() });

export const pinWrappingSchema = z.enum(['pin-only-v1', 'keychain-v2']);
export type PinWrapping = z.infer<typeof pinWrappingSchema>;

export const snapshot = z.strictObject({
  pinWrapping: pinWrappingSchema,
  version: z.literal(1),
  revoked: z.boolean(),
  enrollment: enrollment.optional(),
  keys: z.record(
    z.string(),
    z.strictObject({ envelope: wrappedKeySchema, used: z.number().int().min(0).max(1_048_576) }),
  ),
  units: z.record(z.string(), dataEnvelopeSchema),
  objects: z.record(z.string(), z.union([dataEnvelopeSchema, objectFence])),
  pin: pinSchema,
  outbox: persistedRuntimeOutbox.optional(),
});

export type Snapshot = z.infer<typeof snapshot>;
export type Enrollment = z.infer<typeof enrollment>;
export const initialSnapshot = (): Snapshot => ({
  pinWrapping: 'pin-only-v1',
  version: 1,
  revoked: false,
  keys: {},
  units: {},
  objects: {},
  pin: { cursor: 0, checkpoint: null, generation: 1, epoch: 1 },
});

export async function readPrivateJson<T>(
  path: string,
  schema: z.ZodType<T>,
  maxBytes: number,
  schemaError?: string,
): Promise<T | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return undefined;
      }

      throw error;
    },
  );

  if (!file) {
    return undefined;
  }

  try {
    const info = await file.stat();

    const privateFile = await isPrivateFile(path, info);

    if (!privateFile || info.size > maxBytes) {
      throw new VaultError('corrupt');
    }

    const contents = await file.readFile('utf8');

    return schema.parse(JSON.parse(contents));
  } catch (error) {
    if (schemaError && error instanceof z.ZodError) {
      throw new Error(schemaError, { cause: error });
    }

    throw new VaultError('corrupt');
  } finally {
    await file.close();
  }
}

export async function localHouseholdScope(directory: string, requested?: string) {
  if (requested) {
    return z.uuid().parse(requested).toLowerCase();
  }

  const scopes = new Set<string>();

  const files = await readdir(directory);

  for (const name of files) {
    const id = /^household-(.*)\.json$/.exec(name)?.[1];

    if (z.uuid().safeParse(id).success) {
      scopes.add(id!);
    }
  }

  if (scopes.size > 1) {
    throw new Error('household_scope_required');
  }

  return scopes.values().next().value;
}
