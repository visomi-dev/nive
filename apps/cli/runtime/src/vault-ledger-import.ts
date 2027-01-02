import { hasImportEffects, importDigest, importReplayDigest, ledgerSchema, recordImportReplay } from '@nive/finance';
import type { MembershipHead } from '@visomi-stack/shared-db';

import { financePlanDigest } from './finance-protocol';
import {
  runtimeImportPlanDigest,
  selectImportDecisions,
  type ImportSelections,
  type RuntimeImportBatch,
  type RuntimeImportPlan,
} from './import-plan';
import { importAccountReview, prepareVaultImport, reconcileVaultImport, type ImportSnapshot } from './vault-import';
import type { VaultLedger } from './vault-ledger';
import { findInvoiceFolios } from './vault-ledger-queries';

export async function prepareLedgerImport(
  vault: Pick<VaultLedger, 'readPersonalSnapshot' | 'writeObject'>,
  head: MembershipHead,
  batch: RuntimeImportBatch,
  {
    readOnly,
    expectedOwnerRfc,
    rejectRecordedCfdi,
    validate,
  }: {
    readOnly: boolean;
    expectedOwnerRfc?: string | null;
    rejectRecordedCfdi: boolean;
    validate?: (snapshot: ImportSnapshot) => Promise<void>;
  },
) {
  const snapshot = await vault.readPersonalSnapshot();

  if (expectedOwnerRfc !== undefined && expectedOwnerRfc !== (snapshot.ledger.ownerRfc ?? null)) {
    throw new Error('plan_changed');
  }

  if (rejectRecordedCfdi) {
    const folios = batch.groups.flatMap(({ rows }) =>
      rows.flatMap(({ source }) => (source.format === 'cfdi' && source.reference ? [source.reference] : [])),
    );

    // The draft binds this snapshot's revision through to publication.
    if (findInvoiceFolios(snapshot.ledger, folios).length) {
      throw new Error('plan_changed');
    }
  }

  await validate?.(snapshot);

  const prepared = await prepareVaultImport(snapshot, batch).catch(importAccountReview);

  if (prepared.status !== 'already_applied') {
    return prepared;
  }

  if (!readOnly && prepared.updated !== snapshot.ledger) {
    await vault.writeObject(head, prepared.updated, snapshot.revision);
  }

  return { status: 'already_applied' } as const;
}

export async function applyLedgerImport(
  vault: VaultLedger,
  head: MembershipHead,
  draft: RuntimeImportPlan,
  digest: string,
  { selections, original }: { selections?: ImportSelections; original?: RuntimeImportPlan },
) {
  const approvalDigest = await financePlanDigest(draft, selections);

  if (digest !== approvalDigest) {
    throw new Error('plan_changed');
  }

  // Derive the final plan inside the vault from the approved draft and selections.
  const plan = selectImportDecisions(draft, selections);
  const receiptPlan = original ? selectImportDecisions(original, selections) : plan;
  const finalPlanDigest = await runtimeImportPlanDigest(receiptPlan);
  const { ledger, revision } = await vault.readPersonalSnapshot();
  const receipt = ledger.imports.find(({ id }) => id === plan.batch.requestId);

  if (receipt) {
    if (receipt.finalPlanDigest !== finalPlanDigest) {
      throw new Error('import_conflict');
    }

    const updated = await recordImportReplay(ledger, plan.batch, plan.rowOptions);

    if (updated !== ledger) {
      await vault.writeObject(head, updated, revision);
    }

    return { status: 'already_applied' };
  }

  if (revision !== plan.baseRevision) {
    throw new Error('plan_changed');
  }

  const updated = await reconcileVaultImport(ledger, plan, finalPlanDigest).catch(importAccountReview);

  if ('status' in updated) {
    return updated;
  }

  const effects = plan.batch.groups.some((_, index) => hasImportEffects(plan, index + 1));

  if (updated === ledger) {
    const batchDigest = await importDigest(plan.batch);
    const replayDigest = await importReplayDigest(batchDigest, plan.rowOptions, plan.batch.paymentsInCurrentBalance);
    const receiptOnly = ledgerSchema.parse({
      ...ledger,
      imports: [...ledger.imports, { id: plan.batch.requestId, digest: replayDigest, finalPlanDigest }],
    });

    await vault.writeObject(head, receiptOnly, revision);
  } else {
    await vault.writeObject(head, updated, revision);
  }

  return { status: effects ? 'applied' : 'already_applied' };
}
