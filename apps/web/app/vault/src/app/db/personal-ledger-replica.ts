import {
  diffPersonalLedger,
  joinPersonalLedger,
  parsePersonalLedgerIndex,
  readPersonalLedgerBlock,
  personalLedgerObjectId,
  personalLedgerWriteCapacity,
  reuseStagedPersonalLedgerBlocks,
  LedgerStorageLimit,
  LedgerBlockRevisionConflict,
  LedgerUpgradeRequired,
  type Ledger,
  type PersonalLedgerBlock,
  type PersonalLedgerLayout,
  type PersonalLedgerWrite,
} from '@nive/finance';
import { HttpErrorResponse } from '@angular/common/http';
import { syncWriteMembers, VaultError, type DataEnvelope, type WrappingContext } from '@visomi-stack/shared-db';
import { prepareSyncWrites, type DeviceCustody, type SyncReplica } from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';

import type { VaultSession } from '../shared/vault/vault-session';

import type { VaultObject } from './vault-contracts';
import { openReplicaObject } from './vault-transport';

type Access = {
  storage: IndexedDbReplicaStorage;
  replica: SyncReplica;
  id: string;
  binding: WrappingContext;
  custody: DeviceCustody;
  view: Window;
};

type VerifiedPersonalBlock = { envelope: DataEnvelope; block: PersonalLedgerBlock };
export type VerifiedPersonalBlocks = ReadonlyMap<string, VerifiedPersonalBlock>;
type ReadAccess = Access & { current: () => void };

function sameEnvelope(left: DataEnvelope, right: DataEnvelope | undefined): boolean {
  return (
    left.format === right?.format &&
    left.version === right.version &&
    left.algorithm === right.algorithm &&
    left.nonce === right.nonce &&
    left.ciphertext === right.ciphertext &&
    JSON.stringify(left.context) === JSON.stringify(right.context)
  );
}

function freezeLedgerValue<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);

    for (const child of Object.values(value)) {
      freezeLedgerValue(child);
    }
  }

  return value;
}

async function authenticatePersonalBlock(
  { binding, current }: ReadAccess,
  vault: VaultSession,
  envelope: DataEnvelope,
  reference: PersonalLedgerBlock['reference'],
): Promise<VerifiedPersonalBlock> {
  // Snapshot the envelope before the asynchronous authentication.
  const authenticated = structuredClone(envelope);
  const { text } = await openReplicaObject(binding, vault, reference.objectId, authenticated);

  current();

  if (text === null) {
    throw new LedgerBlockRevisionConflict();
  }

  return { envelope: authenticated, block: freezeLedgerValue(readPersonalLedgerBlock(reference, text)) };
}

async function stagedPersonalBlocks({ storage, id }: Access, indexEnvelope: DataEnvelope | undefined) {
  const pending = await storage.pending(id);
  const members = pending ? syncWriteMembers(pending) : [];
  const matches = members.some(
    ({ envelope }) => envelope.context.objectId === personalLedgerObjectId && sameEnvelope(envelope, indexEnvelope),
  );

  return new Map(matches ? members.map(({ envelope }) => [envelope.context.objectId, envelope]) : []);
}

export async function openPersonalLedgerBlocks(
  object: VaultObject,
  access: ReadAccess,
  vault: VaultSession,
  indexEnvelope: DataEnvelope | undefined,
  previous: VerifiedPersonalBlocks | undefined,
): Promise<{ object: VaultObject; verified?: VerifiedPersonalBlocks }> {
  if (object.text === null) {
    return { object };
  }

  try {
    const index = parsePersonalLedgerIndex(object.text);

    const staged = await stagedPersonalBlocks(access, indexEnvelope);
    const verified = new Map<string, VerifiedPersonalBlock>();
    const blocks: PersonalLedgerBlock[] = [];

    for (const reference of index.blocks) {
      const { objectId, revision } = reference;
      const envelope = await (staged.get(objectId) ?? access.storage.unit(access.id, objectId));

      access.current();

      if (envelope?.context.revision !== revision) {
        throw new LedgerBlockRevisionConflict();
      }

      const cached = previous?.get(objectId);

      if (
        cached &&
        sameEnvelope(envelope, cached.envelope) &&
        JSON.stringify(reference) === JSON.stringify(cached.block.reference)
      ) {
        blocks.push(cached.block);
        verified.set(objectId, cached);
        continue;
      }

      const authenticated = await authenticatePersonalBlock(access, vault, envelope, reference);

      blocks.push(authenticated.block);
      verified.set(objectId, authenticated);
    }

    const text = JSON.stringify(joinPersonalLedger(index, blocks));
    const layout = { index, blocks };

    return { object: freezeLedgerValue({ ...object, draft: undefined, text, layout }), verified };
  } catch (error) {
    if (error instanceof LedgerUpgradeRequired) {
      throw new VaultError('unsupported-version');
    }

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
