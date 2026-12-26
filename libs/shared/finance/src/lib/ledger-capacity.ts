import type { Ledger } from './ledger';

// At ~318 bytes per movement, 50,000 movements start at ~16 MB before vault padding and history.
export const maxLedgerMovements = 50_000;
const ledgerMovementWarning = maxLedgerMovements * 0.8;
const ledgerMovementNearLimit = maxLedgerMovements * 0.95;

export function remainingLedgerMovements(ledger: Ledger): number {
  return maxLedgerMovements - ledger.movements.length;
}

export function ledgerMovementCapacity(count: number) {
  if (count < ledgerMovementWarning) {
    return null;
  }

  return { remaining: maxLedgerMovements - count, nearLimit: count >= ledgerMovementNearLimit };
}

export class LedgerMovementLimit extends Error {
  constructor() {
    super('ledger_movement_limit');
  }
}

export function requireLedgerMovementCapacity(ledger: Ledger, additional = 1): void {
  if (remainingLedgerMovements(ledger) < additional) {
    throw new LedgerMovementLimit();
  }
}
