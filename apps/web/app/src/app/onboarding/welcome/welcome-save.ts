import { applyChangePlan, changePlanDigest, type ChangePlan, type ImportReceipt, type Ledger } from '@nive/finance';

import type { LedgerStore } from '../../finance/personal/ledger-store';

export function welcomeSaveReceipt(ledger: Ledger | null | undefined, saveId: string | undefined) {
  return ledger?.history?.find(({ requestId }) => requestId === saveId);
}

function postedMovementIds({ rowOutcomes }: ImportReceipt): string[] {
  return rowOutcomes?.flatMap((entry) => (entry.outcome === 'post' ? [entry.movementId] : [])) ?? [];
}

export function welcomeImportedCount(ledger: Ledger | null, importId: string): number | null {
  const receipts = ledger?.imports ?? [];
  const index = receipts.findIndex(({ id }) => id === importId);

  if (index === -1) {
    return null;
  }

  // Reconciliation receipts can carry aliases for movements already posted by a previous import.
  const previous = new Set(receipts.slice(0, index).flatMap(postedMovementIds));

  return new Set(postedMovementIds(receipts[index]).filter((id) => !previous.has(id))).size;
}

export async function saveWelcomePlan(
  store: LedgerStore,
  requestId: string,
  today: string,
  operationsFor: (ledger: Ledger) => ChangePlan['operations'],
  authorize: () => boolean,
): Promise<void> {
  const current = store.guardReady();
  const { ledger, revision } = await store.runtimeSnapshot();

  if (welcomeSaveReceipt(ledger, requestId)) {
    return;
  }

  const plan: ChangePlan = { requestId, operations: operationsFor(ledger) };
  const digest = await changePlanDigest(plan);
  const result = await applyChangePlan(ledger, plan, digest, () => crypto.randomUUID(), today);

  await store.update(
    () => result.ledger,
    () => current() && authorize(),
    revision,
  );
}
