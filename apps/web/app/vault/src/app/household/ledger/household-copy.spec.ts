import { addAccount, emptyLedger, editMovement, postMovement } from '@nive/finance';
import { createHouseholdLedger } from '@nive/household';

import {
  copyHouseholdEntries,
  householdCopyEntries,
  linkHouseholdCopies,
  prepareHouseholdCopies,
} from './household-copy';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const scope = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
const accountId = crypto.randomUUID();
const id = crypto.randomUUID();
const expense = postMovement(
  addAccount(emptyLedger(), accountId, { currency: 'MXN', name: 'Synthetic cash', openingMinor: '0' }),
  id,
  { kind: 'expense', accountId, amountMinor: '300', date: '2026-12-14', note: 'Synthetic groceries' },
);

it.each(['expense', 'contribution'] as const)('reuses the reserved UUID when a %s copy is retried', (kind) => {
  const chosen = new Map([[id, kind]]);
  const reserved = prepareHouseholdCopies(expense, scope, 'MXN', chosen);
  const entries = householdCopyEntries(reserved, chosen);

  expect(reserved.movements[0].householdLink).toBeUndefined();
  expect(prepareHouseholdCopies(reserved, scope, 'MXN', chosen)).toEqual(reserved);
  expect(() => prepareHouseholdCopies(reserved, { ...scope, scopeId: crypto.randomUUID() }, 'MXN', chosen)).toThrow();
  expect(() => prepareHouseholdCopies(expense, scope, 'USD', chosen)).toThrow();

  const saved = copyHouseholdEntries(createHouseholdLedger('MXN', owner), owner.id, entries, 'Shared expense');

  expect([...saved.expenses, ...saved.contributions]).toHaveLength(1);
  expect(JSON.stringify(saved)).not.toContain(id);
  expect(JSON.stringify(saved)).not.toContain(scope.scopeId);
  expect(copyHouseholdEntries(saved, owner.id, entries, 'Shared expense')).toBe(saved);

  const linked = linkHouseholdCopies(reserved, entries);

  expect(linked.movements[0]).toMatchObject({ householdLink: entries[0].copy });
  expect(linked.movements[0].pendingHouseholdCopy).toBeUndefined();
  expect(linkHouseholdCopies(linked, entries)).toEqual(linked);
  expect(() => prepareHouseholdCopies(linked, scope, 'MXN', chosen)).toThrow();
});

it('carries the item amounts and quantity into Household without personal categories', () => {
  const item = { name: 'Synthetic apples', quantity: '2', unitPriceMinor: '100', amountMinor: '200' };
  const itemized = editMovement(expense, id, { items: [{ ...item, category: 'Food' }] });
  const chosen = new Map([[id, 'expense' as const]]);
  const reserved = prepareHouseholdCopies(itemized, scope, 'MXN', chosen);
  const entries = householdCopyEntries(reserved, chosen);
  const saved = copyHouseholdEntries(createHouseholdLedger('MXN', owner), owner.id, entries, 'Shared expense');

  expect(saved.expenses[0].items).toEqual([item]);
  expect(saved.expenses[0].amountMinor).toBe('300');
});
