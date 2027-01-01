import {
  LedgerBlockRevisionConflict,
  LedgerUpgradeRequired,
  joinPersonalLedger,
  loadPersonalLedgerBlocks,
  parsePersonalLedgerIndex,
} from '@nive/finance';
import { householdLedgerObjectId, readHouseholdLayout } from '@nive/household';
import {
  isAssistantJobKeyRecord,
  type DataContext,
  type DataEnvelope,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  prepareSyncWrites,
  validateVaultEnvelope,
  type SyncObjectWrite,
  type ReplicaPin,
} from '@visomi-stack/web-frontend-db';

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

  if (!envelope || envelope.context.kind === 'tombstone' || isAssistantJobKeyRecord(envelope.context)) {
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
    const { ledger: value, layout } = await readHouseholdLayout(root.text, open);

    return { revision: root.revision, value, layout };
  } catch (error) {
    signal.throwIfAborted();

    if (error instanceof LedgerUpgradeRequired) {
      throw error;
    }

    throw new Error('household_ledger_unreadable', { cause: error });
  }
}

export async function prepareLedgerWrite(
  { binding, device, vault }: Pick<RuntimeCustody, 'binding' | 'device' | 'vault'>,
  pin: ReplicaPin,
  current: () => void,
  writes: readonly SyncObjectWrite[],
  householdBatch: boolean,
) {
  const seal = (context: DataContext, text: string) => {
    const plaintext = new TextEncoder().encode(text);

    return vault.encrypt(context, plaintext).finally(() => {
      plaintext.fill(0);
    });
  };

  return prepareSyncWrites({ crypto, binding, custody: device, pin, current }, writes, seal, householdBatch);
}
