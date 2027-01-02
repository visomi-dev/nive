import { TestBed } from '@angular/core/testing';
import { addAccount, editMovement, emptyLedger, postMovement, type CategorizedExpenseItem } from '@nive/finance';
import { createHouseholdLedger } from '@nive/household';

import { ExpenseItemsDetail } from './expense-items-detail';

const accountId = '10000000-0000-4000-8000-000000000001';
const usdId = '10000000-0000-4000-8000-000000000002';
const owner = { id: '20000000-0000-4000-8000-000000000001', name: 'Synthetic owner' };
const cream = { name: 'Cream', quantity: '1', amountMinor: '4000' };
const meat = { name: 'Beef', quantity: '1', amountMinor: '47500' };
const coffee = { name: 'Coffee', quantity: '1', amountMinor: '8000' };
const current = [
  { ...cream, quantity: '5', amountMinor: '20000' },
  { ...coffee, amountMinor: '12500' },
  { name: 'Ice cream', quantity: '1', amountMinor: '12000' },
];
const days = ['01', '03', '05', '07'];

function expense(index: number, items: CategorizedExpenseItem[]) {
  return {
    id: `30000000-0000-4000-8000-00000000000${index}`,
    date: `2026-12-${days[index]}`,
    amountMinor: items.reduce((sum, item) => sum + BigInt(item.amountMinor), 0n).toString(),
    items,
  };
}

function setup(space: 'personal' | 'household', index = 3, day = days[index]) {
  const expenses = days.map((_, i) => expense(i, i === 3 ? current : [cream, meat, coffee]));

  expenses[index].date = `2026-12-${day}`;
  const personal = expenses.reduce(
    (ledger, { id, ...receipt }) => postMovement(ledger, id, { kind: 'expense', accountId, note: '', ...receipt }),
    addAccount(emptyLedger(), accountId, { name: 'Test cash', currency: 'MXN', openingMinor: '0' }),
  );
  const household = {
    ...createHouseholdLedger('MXN', owner),
    expenses: expenses.map((receipt) => ({ ...receipt, payerId: owner.id, description: 'Test purchase' })),
  };
  const receipt = expenses[index];
  const fixture = TestBed.createComponent(ExpenseItemsDetail);
  const host = fixture.nativeElement as HTMLElement;
  const setPurchase = (change: { voided?: boolean; items?: CategorizedExpenseItem[] } = {}) => {
    let items = receipt.items;

    if (space === 'personal') {
      const ledger = change.items ? editMovement(personal, receipt.id, { items: change.items }) : personal;
      const entry = { ...ledger.movements[index], voided: change.voided };

      items = change.items ?? items;
      fixture.componentRef.setInput('purchase', { space, ledger, entry });
    } else {
      const entry = { ...household.expenses[index], ...change };

      items = entry.items;
      fixture.componentRef.setInput('purchase', { space, ledger: household, entry });
    }

    fixture.componentRef.setInput('items', items);
  };

  fixture.componentRef.setInput('currency', 'MXN');
  fixture.componentRef.setInput('amount-minor', receipt.amountMinor);
  fixture.componentRef.setInput('heading-id', 'test-receipt');
  setPurchase();
  fixture.detectChanges();

  return { fixture, host, personal, receipt, setPurchase };
}

describe.each(['personal', 'household'] as const)('%s purchase details', (space) => {
  it('renders the shared comparison and recalculates when recorded items are edited', () => {
    const { fixture, host, setPurchase } = setup(space);

    expect(host.textContent).toContain('$150 less than usual.');
    expect(host.textContent).toContain('The price went up.');
    expect(host.textContent).toContain('It’s the first time you’ve bought it.');
    expect(host.textContent).toContain('What was missing');
    expect(host.querySelector('details')?.open).toBe(false);

    setPurchase({ items: [{ name: 'Beef', quantity: '1', amountMinor: '44500' }] });
    fixture.detectChanges();

    expect(host.textContent).not.toContain('The price went up.');
    expect(host.textContent).toContain('The price went down.');
    expect(host.textContent).not.toContain('Ice cream');
  });

  it('shows the recorded items and a short fallback when history is thin', () => {
    const { host } = setup(space, 0);

    expect(host.textContent).toContain('There aren’t enough past purchases to compare this one yet.');
    expect(host.textContent).toContain('Beef');
    expect(host.querySelector('time')?.dateTime).toBe('2026-12-01');
    expect(host.querySelector('details')).toBeNull();
  });

  it('offers the category detail when no items are due', () => {
    const { host } = setup(space, 3, '06');

    expect(host.textContent).toContain('We couldn’t find a usual amount for this purchase.');
    expect(host.querySelector('details')?.open).toBe(false);
  });

  it('keeps the comparison out of voided and unitemized expense details', () => {
    const { fixture, host, setPurchase } = setup(space);

    setPurchase({ voided: true });
    fixture.detectChanges();

    expect(host.textContent).toContain('Ice cream');
    expect(host.querySelector('details')).toBeNull();
    expect(host.textContent).not.toContain('past purchases to compare');

    setPurchase({ items: [] });
    fixture.detectChanges();

    expect(host.querySelector('details')).toBeNull();
    expect(host.textContent).not.toContain('past purchases to compare');
  });
});

it('names the currency only in a multi-currency Personal space and ignores non-purchases', () => {
  const { fixture, host, personal, receipt } = setup('personal');
  const ledger = addAccount(personal, usdId, { name: 'Test dollars', currency: 'USD', openingMinor: '0' });
  const entry = ledger.movements.find(({ id }) => id === receipt.id)!;

  fixture.componentRef.setInput('purchase', { space: 'personal', ledger, entry });
  fixture.componentRef.setInput('currency-display', 'symbol');
  fixture.detectChanges();

  expect(host.textContent).toContain('It’s the first time you’ve bought it in MXN.');

  fixture.componentRef.setInput('purchase', {
    space: 'personal',
    ledger,
    entry: { ...entry, householdLink: { kind: 'withdrawal' } },
  });

  fixture.detectChanges();

  expect(host.querySelector('details')).toBeNull();
  expect(host.textContent).not.toContain('past purchases to compare');
});
