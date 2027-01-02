import { LOCALE_ID, signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import { createHouseholdLedger, type HouseholdLedger } from '@nive/household';

import { LedgerDay } from '../../finance/personal/ledger-day';
import { HouseholdStore } from '../household-store';
import { HouseholdChecklist } from '../purchases/household-checklist';
import { HouseholdPurchases } from '../purchases/household-purchases';

import { HouseholdLedgerView } from './household-ledger-view';

const owner = { id: '11111111-1111-4111-8111-111111111111', name: 'Synthetic owner' };

function setup(ledger = createHouseholdLedger('MXN', owner), locale = 'en', today?: string) {
  const readOnly = signal(false);

  TestBed.configureTestingModule({
    imports: [HouseholdLedgerView],
    providers: [
      provideRouter([]),
      ...(today ? [{ provide: LedgerDay, useValue: { today: signal(today).asReadonly() } }] : []),
      { provide: LOCALE_ID, useValue: locale },
      { provide: HouseholdStore, useValue: { canSave: () => !readOnly() } },
    ],
  });

  const fixture = TestBed.createComponent(HouseholdLedgerView);
  const host = fixture.nativeElement as HTMLElement;
  const render = async () => {
    fixture.detectChanges();

    await fixture.whenStable();

    fixture.detectChanges();
  };
  const open = async (screen: string) => {
    fixture.componentRef.setInput('screen', screen);

    await render();
  };
  const sync = async (next: HouseholdLedger) => {
    fixture.componentRef.setInput('ledger', next);

    await render();
  };

  fixture.componentRef.setInput('ledger', ledger);

  return { fixture, host, open, readOnly, render, sync };
}

it('groups expenses and contributions by date and places a plus before contributions', async () => {
  const date = '2026-12-08';
  const ledger = {
    ...createHouseholdLedger('MXN', owner),
    expenses: [
      {
        id: crypto.randomUUID(),
        date,
        payerId: owner.id,
        description: 'Groceries',
        amountMinor: '2000',
        group: 'Food',
      },
      { id: crypto.randomUUID(), date: '2026-12-07', payerId: owner.id, description: 'Taxi', amountMinor: '500' },
    ],
    contributions: [{ id: crypto.randomUUID(), date, memberId: owner.id, amountMinor: '3500' }],
  };
  const { fixture, host, open } = setup(ledger, 'en', '2027-01-01');

  fixture.componentRef.setInput('month', '2026-12');

  await open('');

  expect(host.querySelector('[aria-labelledby="household-recent-heading"] a time')?.textContent?.trim()).toBe(
    'Dec 8, 2026',
  );

  await open('expenses');

  const groups = host.querySelectorAll('[aria-labelledby^="household-day-"]');

  expect([...groups].map((group) => group.querySelector('time')?.textContent?.trim())).toEqual([
    'December 8, 2026',
    'December 7, 2026',
  ]);

  expect(groups[0].querySelector('time')?.getAttribute('datetime')).toBe(date);

  expect(groups[0].querySelectorAll('li')).toHaveLength(2);
  expect(groups[0].textContent).toContain('Food');
  expect(groups[0].textContent).toContain('+$35');
  expect(groups[1].querySelectorAll('li')).toHaveLength(1);
});

it('shows exact shares of posted spending and omits the bar with one member', async () => {
  const guest = { id: crypto.randomUUID(), name: 'Synthetic guest' };
  const date = '2026-12-12';
  const first = { id: crypto.randomUUID(), date, payerId: owner.id, description: 'Groceries', amountMinor: '201' };
  const ledger = { ...createHouseholdLedger('MXN', owner), expenses: [first] };
  const { fixture, host, open, sync } = setup(ledger);

  fixture.componentRef.setInput('month', '2026-12');

  await open('');

  expect(host.querySelector('[role="meter"]')).toBeNull();

  await sync({
    ...ledger,
    members: [owner, guest],
    expenses: [
      first,
      { ...first, id: crypto.randomUUID(), payerId: guest.id, amountMinor: '100' },
      { ...first, id: crypto.randomUUID(), payerId: guest.id, amountMinor: '900', voided: true },
    ],
  });

  expect([...host.querySelectorAll('[role="meter"]')].map((bar) => bar.getAttribute('aria-valuenow'))).toEqual([
    '66.77',
    '33.22',
  ]);
});

it('keeps the empty state and period browsing available with read-only access', async () => {
  const { fixture, host, open, readOnly, render } = setup();

  readOnly.set(true);
  fixture.componentRef.setInput('month', '2026-12');

  await open('');

  expect(host.querySelector('.workspace-empty')?.textContent).toContain('See what you spend together.');
  const history = host.querySelector('.workspace-empty a');

  expect(history?.textContent?.trim()).toBe('View all');
  expect(history?.getAttribute('href')).toBe('/household/expenses');
  expect(host.querySelector('a[href="/household/expenses/add"]')?.classList.contains('invisible')).toBe(true);
  expect(host.querySelector('.household-comparison')).toBeNull();

  await open('expenses');

  expect(host.querySelector('.workspace-empty')?.textContent).toContain('No expenses in December yet.');
  expect(host.querySelector('a[href="/household/expenses/contribution"]')).toBeNull();

  host.querySelector<HTMLButtonElement>('[aria-label="Previous month"]')!.click();

  await render();

  expect(host.querySelector('.workspace-empty')?.textContent).toContain('No expenses in November yet.');
});

it('capitalizes the Spanish month labels in the period control and its choices', async () => {
  const ledger = {
    ...createHouseholdLedger('MXN', owner),
    expenses: [
      { id: crypto.randomUUID(), date: '2026-12-04', payerId: owner.id, description: 'Groceries', amountMinor: '400' },
    ],
  };
  const { fixture, host, open } = setup(ledger, 'es');

  fixture.componentRef.setInput('month', '2026-12');

  await open('expenses/months');

  expect(host.querySelector('#household-expense-months-toggle')?.textContent).toContain('Diciembre de 2026');
  expect(host.querySelector('#household-expense-months time')?.textContent).toBe('Diciembre de 2026');

  await open('expenses/recurring');

  expect(host.querySelector('app-period-control .period-label')?.textContent).toBe('Diciembre de 2026');
});

it('keeps View all when the month has contributions without expenses', async () => {
  const ledger = {
    ...createHouseholdLedger('MXN', owner),
    contributions: [{ id: crypto.randomUUID(), date: '2026-12-04', memberId: owner.id, amountMinor: '400' }],
  };
  const { fixture, host, open } = setup(ledger);

  fixture.componentRef.setInput('month', '2026-12');

  await open('');

  expect(host.querySelector('.workspace-empty a')?.textContent).toContain('View all');
});

it('opens the months deep link, restores focus after choice and Escape, and respects calendar limits', async () => {
  const ledger = {
    ...createHouseholdLedger('MXN', owner),
    expenses: [
      { id: crypto.randomUUID(), date: '2026-11-04', payerId: owner.id, description: 'Groceries', amountMinor: '400' },
    ],
  };
  const { fixture, host, open, render } = setup(ledger);

  fixture.componentRef.setInput('month', '2026-12');

  await open('expenses/months');

  const toggle = host.querySelector<HTMLButtonElement>('#household-expense-months-toggle')!;
  const panel = host.querySelector<HTMLElement>('#household-expense-months')!;

  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(toggle.getAttribute('aria-controls')).toBe(panel.id);
  expect(panel.hidden).toBe(false);

  panel.querySelector('button')!.click();

  await render();

  expect(toggle.textContent).toContain('November 2026');
  expect(panel.hidden).toBe(true);
  expect(document.activeElement).toBe(toggle);

  toggle.click();

  await render();

  const selected = panel.querySelector<HTMLButtonElement>('[aria-current="date"]')!;

  selected.focus();
  selected.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  await render();

  expect(panel.hidden).toBe(true);
  expect(document.activeElement).toBe(toggle);

  fixture.componentRef.setInput('month', '0000-01');

  await render();

  expect(host.querySelector<HTMLButtonElement>('[aria-label="Previous month"]')?.disabled).toBe(true);

  fixture.componentRef.setInput('month', '9999-12');

  await render();

  expect(host.querySelector<HTMLButtonElement>('[aria-label="Next month"]')?.disabled).toBe(true);
});

it('groups pending payments, links each kind, and expands four preview rows without moving focus', async () => {
  const purchases = ['2026-12-24', '2026-12-31', '2027-01-03', '2027-01-07'].map((date) => ({
    id: crypto.randomUUID(),
    date,
    name: 'Synthetic market',
    archived: false,
    items: [],
    manualEstimateMinor: date === '2027-01-03' ? undefined : '12000',
  }));
  const ledger = {
    ...createHouseholdLedger('MXN', owner),
    plannedPurchases: purchases,
    recurring: [
      {
        id: crypto.randomUUID(),
        description: 'Synthetic rent',
        dayOfMonth: 20,
        active: true,
        payerId: owner.id,
        amountMinor: '50000',
      },
    ],
  };
  const { fixture, host, open, render } = setup(ledger, 'en', '2026-12-30');

  fixture.componentRef.setInput('month', '2026-12');

  await open('');

  const section = host.querySelector('[aria-labelledby="household-to-pay-heading"]')!;
  const rows = () => [...section.querySelectorAll('a')];

  expect([...section.querySelectorAll('h3')].map((label) => label.textContent)).toEqual([
    expect.stringContaining('Dec'),
    expect.stringContaining('Jan'),
  ]);

  expect(section.textContent).toContain('$740');
  expect(section.textContent).toContain('$120 known');
  expect(section.textContent).toContain('1 without an amount');
  expect(rows()).toHaveLength(4);
  expect(rows()[0].getAttribute('href')).toBe('/household/expenses/recurring#2026-12');
  expect(rows()[1].getAttribute('href')).toBe(`/household/purchases/detail#${purchases[0].id}`);
  expect(rows()[1].querySelector('time')?.textContent?.trim()).toBe('Dec 24');
  expect(rows()[3].querySelector('time')?.textContent?.trim()).toBe('Jan 3, 2027');
  expect(rows()[3].textContent).toContain('No amount');

  const toggle = section.querySelector('button')!;

  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  toggle.focus();
  toggle.click();

  await render();

  expect(rows()).toHaveLength(5);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(toggle);

  toggle.click();

  await render();

  expect(rows()).toHaveLength(4);
  expect(document.activeElement).toBe(toggle);

  fixture.componentRef.setInput('month', '2027-01');

  await render();

  expect(host.querySelector('#household-to-pay-heading')).toBeNull();
});

it('omits the section and its controls when no payments are pending', async () => {
  const { host, open } = setup();

  await open('');

  expect(host.querySelector('#household-to-pay-heading')).toBeNull();
  expect(host.querySelector('[aria-controls="household-to-pay-periods"]')).toBeNull();
});

it('uses the household currency for the summary, ledger, and recurring amounts', async () => {
  const ledger: HouseholdLedger = {
    ...createHouseholdLedger('EUR', owner),
    expenses: [
      {
        id: crypto.randomUUID(),
        date: '2026-12-12',
        payerId: owner.id,
        description: 'Synthetic household expense',
        amountMinor: '153600',
      },
    ],
    recurring: [
      {
        id: crypto.randomUUID(),
        description: 'Synthetic recurring expense',
        dayOfMonth: 17,
        active: true,
        payerId: owner.id,
        amountMinor: '72000',
      },
    ],
  };
  const { fixture, host, open } = setup(ledger, 'es', '2026-12-15');

  fixture.componentRef.setInput('month', '2026-12');

  await open('');

  expect(host.querySelector('[data-household-spent]')?.textContent?.trim()).toBe('€1,536');
  expect(host.querySelector('#household-to-pay-periods')?.textContent).toContain('€720');

  await open('expenses');

  expect(host.querySelector('[aria-labelledby^="household-day-"]')?.textContent).toContain('€1,536');

  await open('expenses/recurring');

  expect(host.textContent).toContain('€720');
});

it('shows the household symbol on planned purchase estimates', async () => {
  const today = '2026-12-15';
  const purchase = {
    id: crypto.randomUUID(),
    date: today,
    name: 'Synthetic purchase',
    archived: false,
    items: [
      { id: crypto.randomUUID(), name: 'Synthetic supplies', quantity: '1', unitPriceMinor: '153600', done: false },
    ],
  };
  const ledger = { ...createHouseholdLedger('EUR', owner), plannedPurchases: [purchase] };

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: LedgerDay, useValue: { today: signal(today) } },
      { provide: HouseholdStore, useValue: { canSave: () => false } },
      { provide: HouseholdChecklist, useValue: { isPending: () => false, items: () => purchase.items } },
    ],
  });

  const fixture = TestBed.createComponent(HouseholdPurchases);

  fixture.componentRef.setInput('screen', 'purchases');
  fixture.componentRef.setInput('day', today);
  fixture.componentRef.setInput('ledger', ledger);

  await fixture.whenStable();

  expect((fixture.nativeElement as HTMLElement).querySelector('.workspace-summary dd')?.textContent?.trim()).toBe(
    '€1,536',
  );
});
