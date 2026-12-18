import { VaultError, type WrappedKey, type WrappingContext } from '@visomi-stack/shared-db';

import type { ClientDatabase } from '../db/database';

type VaultStorage = Awaited<ReturnType<ClientDatabase['vault']>>;

type VaultOperation = {
  ownerId: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
};

export type ReadVaultBinding = (storage: VaultStorage, ownerId: string) => Promise<WrappedKey | undefined> | undefined;

export async function openVaultStorage(
  database: ClientDatabase,
  { ownerId, signal, isCurrent }: VaultOperation,
): Promise<VaultStorage> {
  const storage = await database.vault(ownerId, signal);

  if (!isCurrent()) {
    storage.close();

    throw new VaultError('stale-operation');
  }

  return storage;
}

export async function readVaultBinding({
  database,
  read,
  session,
  document,
}: {
  database: ClientDatabase;
  read: ReadVaultBinding;
  session: VaultOperation;
  document: Document;
}): Promise<WrappingContext | undefined> {
  if (!document.defaultView) {
    throw new VaultError('unavailable');
  }

  const storage = await openVaultStorage(database, session);

  try {
    const wrapped = await read(storage, session.ownerId);

    assertVaultCurrent(session.isCurrent);

    return wrapped?.context;
  } finally {
    storage.close();
  }
}

export function assertVaultCurrent(isCurrent: () => boolean): void {
  if (!isCurrent()) {
    throw new VaultError('stale-operation');
  }
}
