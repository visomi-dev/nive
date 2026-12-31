import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { changeHouseholdLedger, createHouseholdLedger } from '@nive/household';

import { OVERVIEW_SHORTCUTS_VARIANT } from '../../shared/overview-shortcuts-variant';
import { HouseholdStore } from '../household-store';

import { HouseholdLedgerView } from './household-ledger-view';

it.each(['A', 'B'] as const)('orders Household actions and keeps expenses reachable in %s', async (variant) => {
  const owner = { id: '11111111-1111-4111-8111-111111111111', name: 'Synthetic owner' };
  const ledger = changeHouseholdLedger(createHouseholdLedger('MXN', owner), {
    kind: 'add-account',
    value: {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Synthetic account',
      openingMinor: '12000',
      openingDate: '2026-02-01',
    },
  });

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: OVERVIEW_SHORTCUTS_VARIANT, useValue: variant },
      {
        provide: HouseholdStore,
        useValue: {
          canSave: () => true,
          ledger: () => ledger,
          activeMembers: () => ledger.members,
          currentMemberId: () => owner.id,
        },
      },
    ],
  });

  const fixture = TestBed.createComponent(HouseholdLedgerView);
  const host = fixture.nativeElement as HTMLElement;

  fixture.componentRef.setInput('ledger', ledger);

  await fixture.whenStable();

  const action = host.querySelector('.workspace-primary');
  const section = host.querySelector('section[app-overview-accounts]');
  const shortcuts = host.querySelector('.household-shortcuts');
  const menu = host.querySelector('[data-household-field] app-more-options');

  expect(action?.nextElementSibling).toBe(section);
  expect(section?.textContent).toContain('Synthetic account');
  expect(section?.querySelector('.workspace-entry-value')?.textContent?.trim()).toBe('$120');
  expect(host.querySelector('.household-overview-aside a[href="/household/expenses"]')).not.toBeNull();

  if (variant === 'A') {
    expect(section?.nextElementSibling).toBe(shortcuts);
    expect(menu).toBeNull();
  } else {
    expect(shortcuts).toBeNull();
    expect(menu?.querySelector('button')?.getAttribute('aria-label')).toBe('Household shortcuts');
    expect([...menu!.querySelectorAll('a')].map((link) => link.getAttribute('href'))).toEqual([
      '/household/purchases',
      '/household/expenses/charts',
      '/household/expenses/recurring',
      '/household/settings',
    ]);
  }
});
