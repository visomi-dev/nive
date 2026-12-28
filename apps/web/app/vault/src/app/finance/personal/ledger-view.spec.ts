import { describe, expect, it } from 'vitest';

import { formatLedgerMoney, ledgerCurrencyDisplay } from './ledger-view';

describe('ledger currency display', () => {
  it('distinguishes USD and MXN amounts when both currencies occur in the ledger', () => {
    const display = ledgerCurrencyDisplay([{ currency: 'MXN' }, { currency: 'USD' }]);

    expect(formatLedgerMoney('74000', 'MXN', 'es', display, true)).toMatch(/MXN\s+740/);
    expect(formatLedgerMoney('74000', 'USD', 'es', display, true)).toMatch(/USD\s+740/);
    expect(formatLedgerMoney('74000', 'MXN', 'es', ledgerCurrencyDisplay([{ currency: 'MXN' }]), true)).toBe('$740');
  });
});
