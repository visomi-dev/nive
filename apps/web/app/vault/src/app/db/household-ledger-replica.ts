import { LedgerUpgradeRequired } from '@nive/finance';
import { householdLedgerObjectId, readHouseholdLayout } from '@nive/household';
import { VaultError, type DataEnvelope, type WrappingContext } from '@visomi-stack/shared-db';

import type { VaultSession } from '../shared/vault/vault-session';

import type { VaultObject } from './vault-contracts';
import { validateObjectEnvelope } from './vault-transport';

export async function openHouseholdObject(
  binding: WrappingContext,
  vault: VaultSession,
  unit: (objectId: string) => Promise<DataEnvelope | undefined>,
  root?: DataEnvelope,
  draft?: string,
): Promise<VaultObject> {
  if (!root) {
    return { text: null, revision: 0 };
  }

  const open = async (objectId: string, envelope: DataEnvelope) => {
    validateObjectEnvelope(binding, objectId, envelope);

    if (envelope.context.kind !== 'record') {
      throw new VaultError('corrupt');
    }

    const text = await vault.readTextEnvelope(envelope, 'candidate');

    return { text, revision: envelope.context.revision };
  };

  try {
    const object = await open(householdLedgerObjectId, root);
    const { ledger, layout } = await readHouseholdLayout(object.text, async (objectId) => {
      const envelope = await unit(objectId);

      return envelope && open(objectId, envelope);
    });

    return { ...object, draft, household: ledger, ...(layout && { householdLayout: layout }) };
  } catch (error) {
    if (error instanceof LedgerUpgradeRequired) {
      throw new VaultError('unsupported-version');
    }

    if (error instanceof VaultError) {
      throw error;
    }

    throw new VaultError('corrupt');
  }
}
