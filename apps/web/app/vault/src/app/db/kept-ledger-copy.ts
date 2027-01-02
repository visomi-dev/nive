import { emptyLedger, parseLedger } from '@nive/finance';
import { householdLedgerObjectId, parseHouseholdLedger, type HouseholdLedger } from '@nive/household';
import { keyDomainId, syncWriteMembers, type DataEnvelope, type WrappingContext } from '@visomi-stack/shared-db';
import { deviceCustodyContext, type DeviceCustody, type PendingWrite } from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';

import type { VaultSession } from '../shared/vault/vault-session';

import { openHouseholdObject } from './household-ledger-replica';
import { isPersonal, type KeptChange } from './kept-ledger-changes';
import { PersonalVaultDraft } from './personal-vault-draft';
import type { VaultObject } from './vault-contracts';

export type LedgerCopy = KeptChange & { id: string };

export function personalLedgerValue(object: VaultObject) {
  return object.text === null ? emptyLedger() : parseLedger(JSON.parse(object.text));
}

export function personalLedgerCopy(id: string, base: VaultObject, text: string): LedgerCopy {
  return { id, base: personalLedgerValue(base), proposal: parseLedger(JSON.parse(text)) };
}

export async function readHouseholdCopy(
  { storage, id, binding }: { storage: IndexedDbReplicaStorage; id: string; binding: WrappingContext },
  vault: VaultSession,
  pending: PendingWrite,
): Promise<LedgerCopy | undefined> {
  const writes = syncWriteMembers(pending);
  const root = writes.find(({ envelope }) => envelope.context.objectId === householdLedgerObjectId);

  if (!root) {
    return;
  }

  const unit = (objectId: string) => storage.unit(id, objectId);
  const revisions = await Promise.all(writes.map(({ envelope }) => storage.revision(id, envelope.context.objectId)));

  if (writes.some(({ expectedRevision }, index) => expectedRevision !== revisions[index])) {
    return;
  }

  const previous = await unit(householdLedgerObjectId);
  const original = await openHouseholdObject(binding, vault, unit, previous);
  const changed = new Map<string, DataEnvelope>(writes.map(({ envelope }) => [envelope.context.objectId, envelope]));
  const candidateUnit = async (objectId: string) => {
    const envelope = changed.get(objectId);

    if (!envelope) {
      return unit(objectId);
    }

    return envelope.context.kind === 'tombstone' ? undefined : envelope;
  };
  const proposed = await openHouseholdObject(binding, vault, candidateUnit, root.envelope);

  if (original.revision === root.expectedRevision && original.household && proposed.household) {
    return { id: pending.operationId, base: original.household, proposal: proposed.household };
  }

  return undefined;
}

export function currentLedger(copy: LedgerCopy, object: VaultObject) {
  return isPersonal(copy.base) ? personalLedgerValue(object) : object.household;
}

export class LedgerCopyStorage {
  private readonly local: PersonalVaultDraft;

  constructor(
    access: {
      storage: IndexedDbReplicaStorage;
      id: string;
      binding: WrappingContext;
      custody: DeviceCustody;
      view: Window;
    },
    private readonly objectId: string,
    private readonly current: () => void,
  ) {
    this.local = new PersonalVaultDraft(access.storage, access.custody, access.id, access.binding, {
      current,
      crypto: access.view.crypto,
      reviewObjectId: objectId,
      usage: access.storage.encryptionUsage?.(
        keyDomainId(access.binding.ownerId, deviceCustodyContext(access.binding).key),
      ),
    });
  }

  async read(id: string) {
    const draft = await this.local.read();

    if (!draft) {
      return undefined;
    }

    const copy = JSON.parse(draft.text) as LedgerCopy;

    if (copy.id !== id) {
      return undefined;
    }

    const parse = (value: unknown) =>
      this.objectId === householdLedgerObjectId ? parseHouseholdLedger(value as HouseholdLedger) : parseLedger(value);

    return { id, base: parse(copy.base), proposal: parse(copy.proposal) };
  }

  async save(copy: LedgerCopy, pending: boolean) {
    const previous = await this.local.read();

    if (previous && (JSON.parse(previous.text) as LedgerCopy).id === copy.id) {
      return;
    }

    await this.local.save(
      JSON.stringify(copy),
      0,
      previous,
      this.current,
      pending ? { operationId: copy.id } : undefined,
    );
  }

  async prepare(copy: LedgerCopy) {
    const { envelope } = await this.local.prepare(JSON.stringify(copy), 0);

    return { key: this.local.key, envelope };
  }

  async clear(id: string) {
    const previous = await this.local.read();

    if (previous && (JSON.parse(previous.text) as LedgerCopy).id === id) {
      await this.local.discard(previous);
    }
  }
}
