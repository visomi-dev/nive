import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { addAccount, emptyLedger, parseLedger, postMovement, type Ledger } from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { LedgerDay } from '../ledger-day';
import { LedgerStore } from '../ledger-store';

import { PersonalIndex } from './personal-index';

const id = (index: number) => `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const today = '2026-12-15';

async function render(ledger: Ledger, writable = true) {
  const canWrite = signal(writable);

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: LedgerDay, useValue: { today: signal(today) } },
      { provide: LedgerStore, useValue: { ledger: signal(ledger) } },
      { provide: VaultWorkspace, useValue: { canWriteObject: canWrite } },
    ],
  });

  const fixture = TestBed.createComponent(PersonalIndex);

  await fixture.whenStable();

  return { fixture, page: fixture.nativeElement as HTMLElement, canWrite };
}

it('shows active balances and spending by currency and excludes shared expenses from the overview', async () => {
  let ledger = addAccount(emptyLedger(), id(1), { name: 'Cash', currency: 'MXN', openingMinor: '100000' });

  ledger = addAccount(ledger, id(2), { name: 'Travel', currency: 'USD', openingMinor: '10000' });
  ledger = postMovement(ledger, id(3), {
    kind: 'expense',
    accountId: id(1),
    date: '2026-11-01',
    amountMinor: '3000',
    note: 'Books',
  });

  ledger = postMovement(ledger, id(4), {
    kind: 'expense',
    accountId: id(1),
    date: today,
    amountMinor: '5000',
    note: 'Market',
  });

  ledger = postMovement(ledger, id(5), {
    kind: 'expense',
    accountId: id(2),
    date: today,
    amountMinor: '1500',
    note: 'Transit',
  });

  ledger = postMovement(ledger, id(6), {
    kind: 'expense',
    accountId: id(1),
    date: today,
    amountMinor: '10000',
    note: 'Shared groceries',
  });

  ledger = parseLedger({
    ...ledger,
    movements: ledger.movements.map((entry) =>
      entry.id === id(6)
        ? { ...entry, householdLink: { entryId: id(7), tenantId: id(8), scopeId: id(9), kind: 'expense' } }
        : entry,
    ),
  });

  const { page } = await render(ledger);
  const spending = [...page.querySelectorAll('[data-personal-spent]')].map((amount) => amount.textContent?.trim());

  expect(spending).toEqual(['MXN\u00a050', 'USD\u00a015']);
  expect(page.querySelector('.workspace-comparison')?.textContent).toContain('20 more than you spent');
  expect(page.querySelector('dl')?.textContent).toContain('MXN\u00a0820');
  expect(page.querySelector('dl')?.textContent).toContain('USD\u00a085');
  expect(page.textContent).not.toContain('Shared groceries');
});

it('reserves the Add movement slot above the shortcuts until writing is available', async () => {
  const { fixture, page, canWrite } = await render(emptyLedger(), false);
  const action = page.querySelector<HTMLAnchorElement>('.workspace-primary');
  const shortcuts = page.querySelector('ul');

  expect(action?.nextElementSibling).toBe(shortcuts);
  expect(page.querySelector('#personal-to-pay-heading')).toBeNull();
  expect(action?.classList.contains('invisible')).toBe(true);
  expect(action?.hasAttribute('href')).toBe(false);
  expect(page.querySelectorAll('a[app-workspace-shortcut]')).toHaveLength(6);
  expect(page.querySelector('.workspace-empty')?.textContent).toContain('See where your money goes');
  expect(page.querySelector('[data-personal-spent]')?.textContent?.trim()).toBe('$0');

  canWrite.set(true);

  await fixture.whenStable();

  expect(page.querySelector('.workspace-primary')).toBe(action);
  expect(action?.nextElementSibling).toBe(shortcuts);
  expect(action?.classList.contains('invisible')).toBe(false);
  expect(action?.getAttribute('href')).toBe('/personal/movements/add');
});

it('shows separate currency totals and expands undated shopping lists after debt payments', async () => {
  let ledger = emptyLedger();

  for (const [index, date, currency] of [
    [1, 2, 'MXN'],
    [2, 5, 'USD'],
    [3, 10, 'MXN'],
    [4, 21, 'MXN'],
  ] as const) {
    ledger = addAccount(ledger, id(index), {
      name: `Synthetic debt ${index}`,
      openingMinor: '-20000',
      currency,
      profile: {
        kind: 'debt',
        subtype: 'fixed_loan',
        annualRateBps: 0,
        paymentDay: date,
        fixedPaymentMinor: '1000',
      },
    });
  }

  ledger = addAccount(ledger, id(5), { name: 'Synthetic cash', currency: 'MXN', openingMinor: '500' });

  const { page, fixture } = await render({
    ...ledger,
    shoppingLists: [
      {
        id: id(6),
        name: 'Synthetic groceries',
        accountId: id(5),
        archived: false,
        category: 'Food',
        items: [{ id: id(8), name: 'Synthetic rice', estimateMinor: '450' }],
      },
      {
        id: id(7),
        name: 'Synthetic supplies',
        accountId: id(5),
        archived: false,
        category: 'Home',
        items: [{ id: id(9), name: 'Synthetic soap' }],
      },
    ],
  });
  const section = page.querySelector('[aria-labelledby="personal-to-pay-heading"]')!;
  const rows = () => [...section.querySelectorAll('a')];

  expect(section.textContent).toContain('MXN\u00a020');
  expect(section.textContent).toContain('USD\u00a010');
  expect(rows()).toHaveLength(4);
  expect(rows()[0].getAttribute('href')).toBe(`/personal/debts/detail#${id(1)}`);

  const expand = section.querySelector('button')!;

  expand.focus();
  expand.click();

  await fixture.whenStable();

  expect(expand.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(expand);
  expect(rows()).toHaveLength(6);
  expect(section.querySelectorAll('time')).toHaveLength(4);
  expect(rows()[4].getAttribute('href')).toBe(`/personal/shopping/detail#${id(6)}`);
  expect(rows()[4].textContent).toContain('MXN\u00a04.50');
  expect(rows()[5].textContent).toContain('No amount');
});
