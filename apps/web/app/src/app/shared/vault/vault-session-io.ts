import { VaultError, type WrappedKey, type WrappingContext } from '@visomi-stack/shared-db';

import type { ClientDatabase } from '../db/database';

import { mainVaultOrigin, type CustodyMigration } from './custody-migration';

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
  migration,
}: {
  database: ClientDatabase;
  read: ReadVaultBinding;
  session: VaultOperation;
  document: Document;
  migration?: CustodyMigration;
}): Promise<WrappingContext | undefined> {
  if (!document.defaultView) {
    throw new VaultError('unavailable');
  }

  const storage = await openVaultStorage(database, session);
  const previousOrigin = mainVaultOrigin(document);

  try {
    let wrapped = await read(storage, session.ownerId);

    if (migration && previousOrigin && (!wrapped || wrapped.context.origin === previousOrigin)) {
      await migration.prepare(session.ownerId, session.signal);

      const copied = await read(storage, session.ownerId);

      wrapped ??= copied;
    }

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
