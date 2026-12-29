import { planHouseholdLedger, type HouseholdLedger } from './household-ledger';
import type { HouseholdTick } from './household-purchases';

export function replayHouseholdTicks(ledger: HouseholdLedger, ticks: readonly HouseholdTick[]): HouseholdLedger {
  return planHouseholdLedger(ledger, false, (apply) => {
    let latest = ledger;

    for (const tick of ticks) {
      const purchase = latest.plannedPurchases?.find(({ id }) => id === tick.id);
      const item = purchase?.items.find(({ id }) => id === tick.itemId);

      if (!purchase || purchase.archived || purchase.expenseId || !item || item.done === tick.done) {
        continue;
      }

      latest = apply(tick);
    }
  });
}
