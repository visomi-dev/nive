import {
  LedgerBlockRevisionConflict,
  joinPersonalLedger,
  loadPersonalLedgerBlocks,
  parseLedger,
  parsePersonalLedgerIndex,
} from '@nive/finance';
import { householdLedgerObjectId, readHouseholdLedger } from '@nive/household';
import type { DataEnvelope, WrappingContext } from '@visomi-stack/shared-db';
import { validateVaultEnvelope } from '@visomi-stack/web-frontend-db';

import type { RuntimeCustody } from './vault-custody';
import type { FileVaultStorage } from './vault-storage';

export async function readLedgerUnit(
  storage: FileVaultStorage,
  custody: RuntimeCustody,
  signal: AbortSignal,
  replicaId: string,
  objectId: string,
) {
  const envelope = await storage.unit(replicaId, objectId);

  if (!envelope || envelope.context.kind === 'tombstone') {
    return undefined;
  }

  const text = await openLedgerEnvelope(custody, signal, envelope);

  return { revision: envelope.context.revision, text };
}

export async function openLedgerEnvelope(custody: RuntimeCustody, signal: AbortSignal, envelope: DataEnvelope) {
  const bytes = await custody.vault.decrypt(envelope.context, envelope);

  try {
    signal.throwIfAborted();

    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    bytes.fill(0);
  }
}

export async function readPersonalLedgerLayout(
  text: string,
  storage: FileVaultStorage,
  custody: RuntimeCustody,
  signal: AbortSignal,
  replicaId: string,
) {
  const index = parsePersonalLedgerIndex(text);

  if (!index) {
    return { ledger: parseLedger(JSON.parse(text)) };
  }

  const layout = await loadPersonalLedgerBlocks(index, async (objectId) => {
    const unit = await readLedgerUnit(storage, custody, signal, replicaId, objectId);

    return unit ?? { text: null, revision: 0 };
  }).catch((error: unknown) => {
    if (error instanceof LedgerBlockRevisionConflict) {
      throw new Error('sync_conflict', { cause: error });
    }

    throw error;
  });

  return { ledger: joinPersonalLedger(index, layout.blocks), layout };
}

export async function readHouseholdObject(
  custody: RuntimeCustody,
  binding: WrappingContext,
  signal: AbortSignal,
  unit: (objectId: string) => Promise<DataEnvelope | undefined>,
) {
  const open = async (objectId: string) => {
    const envelope = await unit(objectId);

    if (!envelope) {
      return undefined;
    }

    validateVaultEnvelope(binding, envelope);

    if (envelope.context.objectId !== objectId || envelope.context.kind !== 'record') {
      throw new Error('household_ledger_unreadable');
    }

    const text = await openLedgerEnvelope(custody, signal, envelope);

    return { text, revision: envelope.context.revision };
  };
  const root = await open(householdLedgerObjectId);

  if (!root) {
    return undefined;
  }

  try {
    const value = await readHouseholdLedger(root.text, open);

    return { revision: root.revision, value };
  } catch (error) {
    signal.throwIfAborted();

    throw new Error('household_ledger_unreadable', { cause: error });
  }
}
