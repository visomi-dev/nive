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
