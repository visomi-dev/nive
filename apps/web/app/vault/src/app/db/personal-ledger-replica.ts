import {
  diffPersonalLedger,
  joinPersonalLedger,
  loadPersonalLedgerBlocks,
  parsePersonalLedgerIndex,
  personalLedgerObjectId,
  type Ledger,
  type PersonalLedgerLayout,
  type PersonalLedgerWrite,
} from '@nive/finance';
import { syncWriteMembers, VaultError, type DataEnvelope, type WrappingContext } from '@visomi-stack/shared-db';
import { prepareSyncWrites, type DeviceCustody, type SyncReplica } from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';

import type { VaultSession } from '../shared/vault/vault-session';

import { openReplicaObject, type VaultObject } from './vault-transport';

type Access = {
  storage: IndexedDbReplicaStorage;
  replica: SyncReplica;
  id: string;
  binding: WrappingContext;
  custody: DeviceCustody;
  view: Window;
};

export async function openPersonalLedgerBlocks(
  object: VaultObject,
  access: Access,
  vault: VaultSession,
  indexEnvelope: DataEnvelope | undefined,
): Promise<VaultObject> {
  if (object.text === null) {
    return object;
  }

  try {
    const index = parsePersonalLedgerIndex(object.text);

    if (!index) {
      return object;
    }

    const pending = await access.storage.pending(access.id);
    const members = pending ? syncWriteMembers(pending) : [];
    const matches = members.some(
      (member) =>
        member.envelope.context.objectId === personalLedgerObjectId && member.envelope.nonce === indexEnvelope?.nonce,
    );
    const staged = new Map(matches ? members.map(({ envelope }) => [envelope.context.objectId, envelope]) : []);
    const layout = await loadPersonalLedgerBlocks(index, async (id) => {
      const envelope = await (staged.get(id) ?? access.storage.unit(access.id, id));

      return openReplicaObject(access.binding, vault, id, envelope);
    });

    return { ...object, draft: undefined, text: JSON.stringify(joinPersonalLedger(index, layout.blocks)), layout };
  } catch (error) {
    if (error instanceof VaultError) {
      throw error;
    }

    throw new VaultError('corrupt');
  }
}

export async function preparePersonalLedgerBatches({
  access,
  vault,
  after,
  previous,
  revision,
  current,
  stage,
}: {
  access: Access;
  vault: VaultSession;
  after: Ledger;
  previous?: PersonalLedgerLayout;
  revision: number;
  current: () => void;
  stage: (writes: readonly PersonalLedgerWrite[]) => Promise<void>;
}) {
  const { storage, id, view } = access;
  const plan = diffPersonalLedger(previous, after, revision, () => view.crypto.randomUUID());

  for (const writes of plan.stage) {
    current();

    const latestRevision = await storage.revision(id, personalLedgerObjectId);

    if (latestRevision !== revision) {
      throw new VaultError('revision-conflict');
    }

    await stage(writes);
  }

  const prepared = await preparePersonalBatch(access, vault, plan.publish, current);

  return { ...prepared, retire: plan.retire };
}

export async function preparePersonalBatch(
  { replica, view, binding, custody }: Access,
  vault: VaultSession,
  writes: readonly PersonalLedgerWrite[],
  current: () => void,
) {
  const pin = await replica.requireWriter();
  const value = await prepareSyncWrites(
    { crypto: view.crypto, binding, custody, pin, current },
    writes,
    (context, text) => vault.prepare(context, text),
  );

  await replica.requireWriter(pin);

  return { pin, value };
}
