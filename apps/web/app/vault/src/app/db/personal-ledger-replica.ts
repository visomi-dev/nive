import {
  diffPersonalLedger,
  joinPersonalLedger,
  loadPersonalLedgerBlocks,
  parseLedger,
  parsePersonalLedgerIndex,
  personalLedgerObjectId,
  personalLedgerWriteCapacity,
  reuseStagedPersonalLedgerBlocks,
  LedgerStorageLimit,
  LedgerBlockRevisionConflict,
  type Ledger,
  type PersonalLedgerLayout,
  type PersonalLedgerWrite,
} from '@nive/finance';
import { HttpErrorResponse } from '@angular/common/http';
import { syncWriteMembers, VaultError, type DataEnvelope, type WrappingContext } from '@visomi-stack/shared-db';
import {
  prepareSyncWrites,
  type DeviceCustody,
  type PendingWrite,
  type SyncReplica,
} from '@visomi-stack/web-frontend-db';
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

export async function matchesStagedPersonalDraft(
  write: PendingWrite,
  draft: { text: string; baseRevision: number },
  base: VaultObject,
  open: (envelope: DataEnvelope) => Promise<string>,
  newId: () => string,
): Promise<boolean> {
  const members = syncWriteMembers(write);

  if (
    base.revision !== draft.baseRevision ||
    members.some(({ envelope, expectedRevision }) => expectedRevision !== 0 || envelope.context.kind !== 'record')
  ) {
    return false;
  }

  // Staged blocks get fresh object IDs, but their plaintext matches the draft's planned blocks.
  const { stage } = diffPersonalLedger(base.layout, parseLedger(JSON.parse(draft.text)), base.revision, newId);
  const staged = new Set(stage.flat().map(({ text }) => text));

  for (const { envelope } of members) {
    const text = await open(envelope);

    if (!staged.delete(text)) {
      return false;
    }
  }

  return true;
}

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
    const layout = await loadPersonalLedgerBlocks(index, async (id, revision) => {
      const envelope = await (staged.get(id) ?? access.storage.unit(access.id, id));

      if (envelope?.context.revision !== revision) {
        throw new LedgerBlockRevisionConflict();
      }

      return openReplicaObject(access.binding, vault, id, envelope);
    });

    return { ...object, draft: undefined, text: JSON.stringify(joinPersonalLedger(index, layout.blocks)), layout };
  } catch (error) {
    if (error instanceof VaultError || error instanceof LedgerBlockRevisionConflict) {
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
  stage: (writes: readonly PersonalLedgerWrite[], cursor?: number) => Promise<void>;
}) {
  const { storage, id } = access;
  const prepared = await planPersonalLedgerBatches(access, vault, previous, after, revision);
  const { plan } = prepared;

  let { cursor } = prepared;

  for (const writes of plan.stage) {
    current();

    const latestRevision = await storage.revision(id, personalLedgerObjectId);

    if (latestRevision !== revision) {
      throw new VaultError('revision-conflict');
    }

    await stage(writes, cursor);

    if (cursor !== undefined) {
      cursor += writes.length;
    }
  }

  const publish = await preparePersonalBatch(access, vault, plan.publish, current, cursor);

  return { ...publish, retire: plan.retire };
}

export async function planPersonalLedgerBatches(
  { storage, id, replica, view }: Access,
  vault: VaultSession,
  previous: PersonalLedgerLayout | undefined,
  after: Ledger,
  revision: number,
) {
  const proposed = diffPersonalLedger(previous, after, revision, () => view.crypto.randomUUID());

  if (!proposed.stage.length) {
    return { plan: proposed };
  }

  const pin = await replica.requireWriter();
  const units = await storage.snapshot(id, pin);
  const plan = await reuseStagedPersonalLedgerBlocks(proposed, units, previous, (envelope) =>
    vault.readTextEnvelope(envelope),
  );

  await replica.requireWriter(pin);

  try {
    const cursor = await replica.checkWriteCapacity(personalLedgerWriteCapacity(plan));

    return { plan, cursor };
  } catch (error) {
    if (error instanceof HttpErrorResponse && error.status === 413) {
      throw new LedgerStorageLimit('index');
    }

    throw error;
  }
}

export async function preparePersonalBatch(
  { replica, view, binding, custody }: Access,
  vault: VaultSession,
  writes: readonly PersonalLedgerWrite[],
  current: () => void,
  cursor?: number,
) {
  const pin = await replica.requireWriterAt(cursor);
  const value = await prepareSyncWrites(
    { crypto: view.crypto, binding, custody, pin, current },
    writes,
    (context, text) => vault.prepare(context, text),
  );

  await replica.requireWriter(pin);

  return { pin, value };
}
