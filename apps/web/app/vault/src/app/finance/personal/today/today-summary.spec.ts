import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import {
  addAccount,
  budgetPeriodContaining,
  emptyLedger,
  postMovement,
  previousBudgetPeriod,
  setBudget,
} from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { LedgerStore } from '../ledger-store';
import { formatLedgerDate, localDate } from '../ledger-view';

import { TodaySummary } from './today-summary';

const formatDate = (value: string) => formatLedgerDate(value, 'en-US');

it('updates from the unlocked ledger and shows budget, movement and backup details separately', async () => {
  const accountId = '10000000-0000-4000-8000-000000000001';
  const movementId = '10000000-0000-4000-8000-000000000002';
  const ledger = signal(emptyLedger());
  const pending = signal(false);

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: LedgerStore, useValue: { ledger } },
      { provide: VaultWorkspace, useValue: { privateResource: { pending } } },
    ],
  });

  const fixture = TestBed.createComponent(TodaySummary);
  const host = fixture.nativeElement as HTMLElement;
  const section = (id: string) => host.querySelector(`section[aria-labelledby="${id}"]`);

  await fixture.whenStable();

  expect(host.querySelector('h2')!.textContent?.trim()).toBe('Today');
  expect(section('today-accounts')).toBeNull();
  expect(section('today-available')!.textContent).toContain(
    'You don’t have a budget for these days yet. Create one to see what’s left to spend.',
  );

  expect(section('today-available')!.querySelector('a')!.getAttribute('href')).toBe('/personal#personal-budgets');
  expect(section('today-pending')).toBeNull();

  const date = localDate();
  const period = budgetPeriodContaining('monthly', date);
  const prior = previousBudgetPeriod(period);
  const initial = addAccount(ledger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '10000' });
  const spent = postMovement(
    initial,
    movementId,
    { kind: 'expense', accountId, date, amountMinor: '2500', note: 'Synthetic books' },
    'Books',
  );
  const budget = { accountId, category: 'Books', limitMinor: '2000', basisMonths: [] };

  ledger.set(
    setBudget(setBudget(spent, { ...budget, month: prior.start.slice(0, 7) }), {
      ...budget,
      month: date.slice(0, 7),
    }),
  );

  pending.set(true);

  await fixture.whenStable();

  const available = section('today-available')!;
  const pendingSection = section('today-pending')!;
  const recent = section('today-recent')!;

  expect(section('today-accounts')!.textContent).toContain('Net recorded balance');
  expect(section('today-accounts')!.textContent).toContain(`As of ${formatDate(date)}`);
  expect(available.textContent).toContain('What’s left by category');

  expect(available.textContent).toContain(
    'These amounts don’t subtract debt payments or money you set aside for savings.',
  );

  expect(section('today-accounts')!.textContent).toContain('MXN\u00a075.00');
  expect(available.textContent).toMatch(/Over budget by\s+MXN\s5\.00/);
  expect(available.textContent).toContain(`${formatDate(period.start)} to ${formatDate(period.end)}`);
  expect([...available.querySelectorAll('dt')].map((term) => term.textContent?.trim())).toEqual([
    'Planned',
    'Carried over from last time',
    'Spent',
  ]);

  expect(pendingSection.querySelector('a')!.textContent?.trim()).toBe('1 carryover to review');
  expect(pendingSection.querySelector('a')!.getAttribute('href')).toBe('/personal#personal-budgets');
  expect(pendingSection.querySelector('p')!.textContent).toContain('Saved on this device, waiting for backup.');
  expect(pendingSection.querySelector('[role]')).toBeNull();
  expect(recent.querySelector('li')!.textContent).toContain('Synthetic books');
  expect(recent.querySelector('a')!.getAttribute('href')).toBe('/personal#personal-movements');
});
