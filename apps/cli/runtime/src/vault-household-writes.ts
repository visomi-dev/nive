import { ledgerWriteCapacity } from '@nive/finance';
import {
  diffHouseholdLedger,
  HouseholdStorageLimit,
  householdLedgerObjectId,
  householdLedgerText,
  requireWritableHousehold,
  requireHouseholdMerchantWrite,
  requireLegacyHouseholdWriteText,
  reuseStagedHouseholdBlocks,
  parseHouseholdRoot,
  type HouseholdLedger,
  type HouseholdLedgerLayout,
} from '@nive/household';
import { syncWriteMembers, VaultError, type DataEnvelope } from '@visomi-stack/shared-db';
import type { PendingWrite, SyncObjectWrite, SyncReplica } from '@visomi-stack/web-frontend-db';

import { VaultHttpError } from './vault-http';
import { finishLedgerCleanup, requireNoPendingBatch } from './vault-outbox';
import type { FileVaultStorage } from './vault-storage';

type WriteHousehold = {
  storage: FileVaultStorage;
  replica: SyncReplica;
  id: string;
  saved?: { value: HouseholdLedger; layout?: HouseholdLedgerLayout; revision: number };
  ledger: unknown;
  expectedRevision?: number;
  enabled: boolean;
  publishedIntent?: boolean;
  open: (envelope: DataEnvelope) => Promise<string>;
  publish: (
    writes: readonly (Omit<SyncObjectWrite, 'expectedRevision'> & { expectedRevision?: number })[],
    cursor?: number,
    blocks?: boolean,
    phase?: 'stage' | 'publish' | 'retire',
  ) => Promise<void>;
};

export async function writeHousehold(options: WriteHousehold): Promise<void> {
  const { storage, id, saved, ledger, expectedRevision, enabled, publish } = options;

  requireWritableHousehold(saved?.value, enabled);
  requireHouseholdMerchantWrite(saved?.value, ledger as HouseholdLedger);

  if (!enabled || (saved && !saved.layout)) {
    return publish(
      [{ objectId: householdLedgerObjectId, text: householdLedgerText(ledger as HouseholdLedger), expectedRevision }],
      undefined,
      false,
      'publish',
    );
  }

  const revision = saved?.revision ?? 0;

  if (expectedRevision !== undefined && expectedRevision !== revision) {
    throw new Error('sync_conflict');
  }

  await requireNoPendingBatch(storage, id);

  try {
    await publishHouseholdBlocks(options, revision);
  } catch (error) {
    if (error instanceof VaultHttpError && error.status === 413) {
      throw new HouseholdStorageLimit();
    }

    if (error instanceof VaultError && error.code === 'revision-conflict') {
      throw new Error('sync_conflict', { cause: error });
    }

    throw error;
  }
}

async function publishHouseholdBlocks(
  { storage, replica, id, saved, ledger, open, publish, publishedIntent = false }: WriteHousehold,
  revision: number,
) {
  const after = { ...(ledger as HouseholdLedger), version: 3 as const };
  let plan = diffHouseholdLedger(saved?.layout, after, revision, () => crypto.randomUUID());
  let cursor: number | undefined;

  if (plan.stage.length) {
    const pin = await replica.requireWriter();
    const units = await storage.snapshot(id, pin);

    const reused = await reuseStagedHouseholdBlocks(plan, units, saved?.layout, open);

    plan = reused;

    await replica.requireWriter(pin);

    const capacity = ledgerWriteCapacity(plan);

    const checked = await replica.checkWriteCapacity(capacity);

    cursor = checked;
  }

  for (const batch of plan.stage) {
    const latest = await storage.revision(id, householdLedgerObjectId);

    if (latest !== revision) {
      throw new Error('sync_conflict');
    }

    await publish(batch, cursor, true, 'stage');

    if (cursor !== undefined) {
      cursor += batch.length;
    }
  }

  await publish(plan.publish, cursor, true, 'publish');

  await finishLedgerCleanup(async () => {
    for (const batch of plan.retire) {
      const pin = await replica.requireWriter();
      const latest = await storage.revision(id, householdLedgerObjectId);

      if (latest !== revision + 1) {
        break;
      }

      await publish(batch, pin.cursor, true, 'retire');
    }
  }, publishedIntent);
}

export function legacyHouseholdWriteRevision(
  revision: number | undefined,
  ledger: HouseholdLedger | undefined,
  { objectId, kind, text }: Pick<SyncObjectWrite, 'objectId' | 'kind' | 'text'>,
): number | undefined {
  requireWritableHousehold(ledger);

  if (objectId !== householdLedgerObjectId) {
    return undefined;
  }

  if (kind) {
    throw new Error('invalid');
  }

  requireLegacyHouseholdWriteText(text);
  requireHouseholdMerchantWrite(ledger, parseHouseholdRoot(text) as HouseholdLedger);

  return revision ?? 0;
}

export async function pendingAddsFirstAccount(
  pending: PendingWrite,
  saved: WriteHousehold['saved'],
  open: WriteHousehold['open'],
) {
  if (saved?.value.accounts?.length) {
    return false;
  }

  const root = syncWriteMembers(pending).find(
    ({ expectedRevision, envelope: { context } }) =>
      context.objectId === householdLedgerObjectId &&
      context.kind === 'record' &&
      expectedRevision === (saved?.revision ?? 0),
  );

  if (!root) {
    return false;
  }

  const text = await open(root.envelope);

  return Boolean(parseHouseholdRoot(text).accounts?.length);
}
