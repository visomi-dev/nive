import {
  addAccount,
  changePersonalMerchants,
  emptyLedger,
  LedgerUpgradeRequired,
  maxMerchants,
  merchantReports,
  postMovement,
} from '@nive/finance';
import { expect, it } from 'vitest';

import { copyHouseholdEntries, householdCopyEntries, prepareHouseholdCopies } from './household-copy';
import { createHouseholdLedger, changeHouseholdLedger } from './household-ledger';
import {
  householdLedgerText,
  joinHouseholdLedger,
  parseHouseholdRoot,
  readHouseholdLedger,
  splitHouseholdLedger,
} from './household-ledger-codec';
import { changeHouseholdMerchants, householdMerchantExpenses } from './household-merchants';

const id = () => crypto.randomUUID();
const owner = { id: id(), name: 'Synthetic member' };
const name = 'Synthetic shop';

it('keeps a full archived directory in both v4 storage layouts and still enforces capacity', () => {
  const merchants = Array.from({ length: maxMerchants }, () => ({ id: id(), name, archived: true as const }));
  const ledger = { ...createHouseholdLedger('MXN', owner), merchants };
  const text = householdLedgerText(ledger);
  const { index, units } = splitHouseholdLedger(ledger, id);

  expect(JSON.parse(text).version).toBe(4);
  expect(parseHouseholdRoot(text)).toEqual(ledger);
  expect(index.version).toBe(4);
  expect(joinHouseholdLedger(index, units).merchants).toEqual(merchants);
  expect(() => changeHouseholdMerchants(ledger, { kind: 'add', value: { name } }, id())).toThrow('merchant_limit');
});

it('keeps legacy bytes, reads flat and indexed merchant roots and rejects future versions', async () => {
  const base = createHouseholdLedger('MXN', owner);
  const merchantId = id();
  const expense = { id: id(), payerId: owner.id, description: name, amountMinor: '200', date: '2026-01-04' };

  expect(householdLedgerText(base)).toBe(
    JSON.stringify({ version: 2, currency: 'MXN', members: [owner], expenses: [], contributions: [] }),
  );
  expect(JSON.stringify(splitHouseholdLedger(base, id).index)).toBe(
    JSON.stringify({ currency: 'MXN', members: [owner], version: 3, blocks: [] }),
  );
  const ledger = changeHouseholdLedger(changeHouseholdMerchants(base, { kind: 'add', value: { name } }, merchantId), {
    kind: 'add-expense',
    value: { ...expense, merchantId },
  });
  const flat = householdLedgerText(ledger);

  expect(JSON.parse(flat).version).toBe(4);
  const restored = await readHouseholdLedger(flat, async () => undefined);

  expect(restored).toEqual(ledger);
  const layout = splitHouseholdLedger(ledger, id);

  expect(layout.index.version).toBe(4);
  const root = parseHouseholdRoot(JSON.stringify(layout.index));

  expect('blocks' in root && joinHouseholdLedger(root, layout.units)).toEqual({ ...ledger, version: 3 });
  expect(() => parseHouseholdRoot(JSON.stringify({ ...layout.index, version: 5 }))).toThrow(LedgerUpgradeRequired);
  expect(merchantReports(householdMerchantExpenses(ledger))[0]).toMatchObject({ amountMinor: '200', purchases: 1 });
});

it('copies no Personal merchant data without a destination choice', () => {
  const accountId = id();
  const movementId = id();
  const personalMerchantId = id();
  const account = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic account',
    currency: 'MXN',
    openingMinor: '0',
  });
  const personal = postMovement(
    changePersonalMerchants(
      account,
      {
        kind: 'add',
        value: { name, identifications: [{ country: 'MX', type: 'RFC', number: 'ABC010101AB1' }] },
      },
      personalMerchantId,
    ),
    movementId,
    {
      kind: 'expense',
      accountId,
      note: 'Synthetic expense',
      date: '2026-01-01',
      amountMinor: '300',
      merchantId: personalMerchantId,
    },
  );
  const selection = new Map([[movementId, 'expense' as const]]);
  const reserved = prepareHouseholdCopies(personal, { tenantId: id(), scopeId: id() }, 'MXN', selection);
  const entries = householdCopyEntries(reserved, selection);
  const base = createHouseholdLedger('MXN', owner);
  const noChoice = copyHouseholdEntries(base, owner.id, entries, 'Synthetic');

  expect(JSON.stringify(entries)).not.toContain(personalMerchantId);
  expect(noChoice.merchants).toBeUndefined();
  expect(noChoice.expenses[0].merchantId).toBeUndefined();
  const newChoice = new Map([[movementId, { name: 'Household name' }]]);
  const named = copyHouseholdEntries(base, owner.id, entries, 'Synthetic', { merchantChoices: newChoice });

  expect(named.expenses[0].merchantId).toBe(named.merchants?.[0].id);
  expect(named.merchants?.[0]).toMatchObject({ name: 'Household name' });
  expect(named.merchants?.[0].identifications).toBeUndefined();
  expect(copyHouseholdEntries(named, owner.id, entries, 'Synthetic', { merchantChoices: newChoice })).toBe(named);
});
