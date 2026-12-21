import { joinPersonalLedger, loadPersonalLedgerBlocks, parseLedger, parsePersonalLedgerIndex } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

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

  const bytes = await custody.vault.decrypt(envelope.context, envelope);

  try {
    signal.throwIfAborted();

    return {
      revision: envelope.context.revision,
      text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    };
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

    if (!unit) {
      throw new VaultError('corrupt');
    }

    return unit;
  });

  return { ledger: joinPersonalLedger(index, layout.blocks), layout };
}
