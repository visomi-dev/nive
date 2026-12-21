import { LedgerMovementLimit, LedgerUpgradeRequired } from '@nive/finance';
import { expect, it } from 'vitest';

import { financeErrors, financeFailure } from './finance-errors';

it('exposes the transaction limit through the socket allowlist and finance error response', () => {
  const error = new LedgerMovementLimit();
  const message =
    'This change would exceed your limit of 50,000 transactions. Add fewer transactions or edit existing ones.';

  expect(financeErrors.get(error.message)).toBe(message);
  expect(financeFailure(error)).toEqual({ error: 'ledger_movement_limit', message });
  expect(financeFailure(new Error(error.message))).toEqual({ error: 'ledger_movement_limit', message });
});

it('tells an older runtime how to open a newer personal ledger', () => {
  expect(financeFailure(new LedgerUpgradeRequired())).toEqual({
    error: 'ledger_upgrade_required',
    message: 'Update the Nive runtime to open your accounts.',
  });
});
