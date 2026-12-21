import { maxLedgerMovements } from './ledger-capacity';

export const maxPersonalImportRows = 2000;
export const maxPersonalImportTargets = maxLedgerMovements + maxPersonalImportRows;
