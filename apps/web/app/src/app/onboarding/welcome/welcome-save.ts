import { applyChangePlan, changePlanDigest, type ChangePlan, type Ledger } from '@nive/finance';

import type { LedgerStore } from '../../finance/personal/ledger-store';

export function welcomeSaveReceipt(ledger: Ledger | null | undefined, saveId: string | undefined) {
  return ledger?.history?.find(({ requestId }) => requestId === saveId);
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
