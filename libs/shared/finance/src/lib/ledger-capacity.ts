import type { Ledger } from './ledger';

export const maxLedgerMovements = 1000;

export function remainingLedgerMovements(ledger: Ledger): number {
  return maxLedgerMovements - ledger.movements.length;
}

export class LedgerMovementLimit extends Error {
  constructor() {
    super('ledger_movement_limit');
  }
}

export function requireLedgerMovementCapacity(ledger: Ledger): void {
  if (remainingLedgerMovements(ledger) <= 0) {
    throw new LedgerMovementLimit();
  }
}
