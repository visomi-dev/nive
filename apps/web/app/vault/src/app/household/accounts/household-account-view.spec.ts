import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { createHouseholdLedger, planHouseholdLedger } from '@nive/household';

import { LedgerDay } from '../../finance/personal/ledger-day';
import { HouseholdStore } from '../household-store';

import { HouseholdAccountView } from './household-account-view';

it('uses the household currency on the account balance and movements and drops whole fractions', async () => {
  const today = '2026-12-15';
  const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
  const account = { id: crypto.randomUUID(), name: 'Synthetic cash', openingDate: today, openingMinor: '250000' };
  const ledger = planHouseholdLedger(createHouseholdLedger('EUR', owner), true, (apply) => {
    apply({ kind: 'add-account', value: account });
    apply({
      kind: 'add-expense',
      value: {
        id: crypto.randomUUID(),
        date: today,
        payerId: owner.id,
        accountId: account.id,
        amountMinor: '72000',
        description: 'Synthetic expense',
      },
    });
  });

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: LedgerDay, useValue: { today: signal(today) } },
      { provide: HouseholdStore, useValue: { ledger: signal(ledger), canSave: () => false } },
    ],
  });

  const fixture = TestBed.createComponent(HouseholdAccountView);

  fixture.componentRef.setInput('screen', 'accounts/detail');
  fixture.componentRef.setInput('fragment', account.id);

  await fixture.whenStable();

  const host = fixture.nativeElement as HTMLElement;

  expect(host.querySelector('strong.text-3xl')?.textContent?.trim()).toBe('€1,780');
  expect(host.textContent).toContain('−€720');
  expect(host.textContent).not.toContain('€720.00');
});
