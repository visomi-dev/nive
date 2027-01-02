import { createHouseholdLedger, type HouseholdLedger } from '@nive/household';
import { vi } from 'vitest';

import type { HouseholdImportRow } from './household-protocol';

export const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
export const scopeId = crypto.randomUUID();
export const signal = new AbortController().signal;
export const expense = (): Extract<HouseholdImportRow, { kind: 'add-expense' }> => ({
  currency: 'MXN',
  kind: 'add-expense',
  value: {
    id: crypto.randomUUID(),
    date: '2024-01-15',
    amountMinor: '100',
    payerId: owner.id,
    description: 'Synthetic books',
  },
});
export const contribution = (): HouseholdImportRow => ({
  currency: 'MXN',
  kind: 'add-contribution',
  value: { id: crypto.randomUUID(), date: '2024-02-16', amountMinor: '2150', memberId: owner.id },
});
export const file = (...rows: HouseholdImportRow[]) => ({ scopeId, rows });

export function snapshot(version: 2 | 3 = 3) {
  const ledger: HouseholdLedger = { ...createHouseholdLedger('MXN', owner, 'Synthetic Household'), version };

  return {
    scopeId,
    tenantId: crypto.randomUUID(),
    revision: 1,
    epoch: 1,
    generation: 1,
    blocksEnabled: true as const,
    ledger,
    active: new Set([owner.id]),
    save: vi.fn<(value: HouseholdLedger) => Promise<void>>().mockResolvedValue(undefined),
  };
}
