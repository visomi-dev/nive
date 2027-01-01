import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { createHouseholdLedger, type HouseholdLedger, type HouseholdTick, type PlannedPurchase } from '@nive/household';
import { Session } from '@nive/web-angular/auth/session/session';

import { FinanceSaveNotice } from '../../finance/finance-save-notice';
import { HouseholdStore } from '../household-store';

import { HouseholdChecklist } from './household-checklist';
import { HouseholdPurchases } from './household-purchases';

const owner = { id: '11111111-1111-4111-8111-111111111111', name: 'Synthetic owner' };
const day = '2026-12-30';
const purchase: PlannedPurchase = {
  id: '22222222-2222-4222-8222-222222222222',
  date: day,
  name: 'Market',
  archived: false,
  group: 'Groceries',
  items: [
    { id: '33333333-3333-4333-8333-333333333333', name: 'Beans', quantity: '1', unitPriceMinor: '4500', done: false },
  ],
};

async function setup(ledger: HouseholdLedger, fragment?: string, readOnly = false) {
  const checked = signal<HouseholdTick | null>(null);
  const flushBeforeChange = vi.fn(async () => true);

  TestBed.configureTestingModule({
    imports: [HouseholdPurchases],
    providers: [
      provideRouter([]),
      FinanceSaveNotice,
      { provide: Session, useValue: { operationVersion: signal(0) } },
      {
        provide: HouseholdStore,
        useValue: {
          canCheckItems: () => !readOnly,
          canSave: () => !readOnly,
          ledger: () => ledger,
          readOnly: () => readOnly,
        },
      },
      {
        provide: HouseholdChecklist,
        useValue: {
          isPending: () => false,
          flushBeforeChange,
          items: (row: PlannedPurchase) =>
            row.items.map((item) => {
              const tick = checked();

              return tick?.id === row.id && tick.itemId === item.id ? { ...item, done: tick.done } : item;
            }),
          tick: (event: HouseholdTick) => checked.set(event),
        },
      },
    ],
  });

  const fixture = TestBed.createComponent(HouseholdPurchases);
  const host = fixture.nativeElement as HTMLElement;
  const render = async () => {
    fixture.detectChanges();

    await fixture.whenStable();

    fixture.detectChanges();
  };

  fixture.componentRef.setInput('ledger', ledger);
  fixture.componentRef.setInput('day', day);
  fixture.componentRef.setInput('screen', fragment ? 'purchases/detail' : 'purchases');
  fixture.componentRef.setInput('fragment', fragment ?? null);

  await render();

  return { fixture, host, render, flushBeforeChange };
}

it('shows the empty illustration and planning action without period totals', async () => {
  const { host } = await setup(createHouseholdLedger('MXN', owner));

  expect(host.querySelector('app-welcome-art')).not.toBeNull();
  expect(host.textContent).toContain('Make a list of what you’ll buy together.');
  expect(host.querySelector('button.workspace-primary')?.textContent).toContain('Plan a purchase');
  expect(host.querySelector('dl')).toBeNull();
});

it('links to purchases and shows their progress only when they have items', async () => {
  const ledger = createHouseholdLedger('MXN', owner);
  const { host } = await setup({
    ...ledger,
    plannedPurchases: [purchase, { ...purchase, id: 'unpriced', name: 'Bakery', items: [] }],
  });

  const links = host.querySelectorAll<HTMLAnchorElement>('section[aria-labelledby="shopping-to-buy"] a');

  expect(links).toHaveLength(2);
  expect(links[0].getAttribute('href')).toContain(`/purchases/detail#${purchase.id}`);
  expect(links[0].textContent).toContain('Market');
  expect(links[0].textContent).toContain('0 of 1 item');
  expect(links[0].querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  expect(links[1].querySelector('progress')).toBeNull();
  expect(links[1].querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  expect(host.textContent).not.toContain('Left of the estimate');
  expect(host.textContent).not.toContain('Estimates by group');
});

it('keeps the final checked item and Add item in the same plain list', async () => {
  const { host, render } = await setup(
    { ...createHouseholdLedger('MXN', owner), plannedPurchases: [purchase] },
    purchase.id,
  );

  const tick = host.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')!;

  expect(host.querySelector('button[aria-label="Edit Beans"]')).not.toBeNull();

  tick.focus();
  tick.click();

  await render();

  const list = host.querySelector('ul[aria-label="Items"]');

  expect(list?.querySelector('li:last-child')?.textContent).toContain('Add item');
  expect(list?.querySelector('button[aria-pressed="true"]')).toBe(tick);
  expect(tick.textContent).toContain('Beans');
  expect(document.activeElement).toBe(tick);
  expect(host.querySelector('.workspace-shopping-category')).toBeNull();
  expect(host.textContent).toContain('All set');
});

it.each([
  { done: false, index: 0 },
  { done: false, index: 2 },
  { done: true, index: 1 },
])('keeps the same order and focus when toggling row $index (checked: $done)', async ({ done, index }) => {
  const items = ['Beans', 'Apples', 'Limes', 'Carrots'].map((name) => ({
    ...purchase.items[0],
    id: crypto.randomUUID(),
    name,
    done,
  }));
  const { host, render } = await setup(
    { ...createHouseholdLedger('MXN', owner), plannedPurchases: [{ ...purchase, items }] },
    purchase.id,
  );
  const produce = host.querySelector('[aria-labelledby="purchase-category-produce"]')!;
  const buttons = [...produce.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')];
  const tick = buttons[index];

  tick.focus();
  tick.click();

  await render();

  expect([...produce.querySelectorAll('button[aria-pressed]')]).toEqual(buttons);
  expect(tick.getAttribute('aria-pressed')).toBe(String(!done));
  expect(document.activeElement).toBe(tick);
});

it('shows the remaining estimate only for a linked, non-voided expense in the period', async () => {
  const expense = { id: crypto.randomUUID(), date: day, payerId: owner.id, description: 'Market', amountMinor: '3600' };
  const ledger = {
    ...createHouseholdLedger('MXN', owner),
    expenses: [expense],
    plannedPurchases: [{ ...purchase, expenseId: expense.id }],
  };

  const { fixture, host, render } = await setup(ledger);

  expect(host.querySelector('section[aria-labelledby="shopping-bought"] a')?.textContent).toContain('Market');
  expect(host.textContent).toContain('Left of the estimate');
  expect([...host.querySelectorAll('dd')].map((value) => value.textContent?.trim())).toEqual(['$45', '$9']);

  fixture.componentRef.setInput('ledger', { ...ledger, expenses: [{ ...expense, voided: true }] });

  await render();

  expect(host.textContent).not.toContain('Left of the estimate');
  expect(host.querySelector('section[aria-labelledby="shopping-bought"] a')?.textContent).toContain('Market');
});

it.each(['recorded', 'archived', 'read-only'])(
  'keeps the checklist visible without item controls when %s',
  async (state) => {
    const row = {
      ...purchase,
      archived: state === 'archived',
      expenseId: state === 'recorded' ? crypto.randomUUID() : undefined,
      items: [{ ...purchase.items[0], done: true }],
    };
    const { host } = await setup(
      { ...createHouseholdLedger('MXN', owner), plannedPurchases: [row] },
      row.id,
      state === 'read-only',
    );

    const list = host.querySelector('ul[aria-label="Items"]');

    expect(list?.textContent).toContain('Beans');
    expect(list?.querySelector('button')).toBeNull();
    expect(host.textContent).not.toContain('Add item');
    expect(host.textContent).not.toContain('Record purchase');
  },
);

it('reports an accepted purchase save interrupted while waiting for the checklist flush', async () => {
  const { fixture, host, flushBeforeChange } = await setup(
    { ...createHouseholdLedger('MXN', owner), plannedPurchases: [purchase] },
    purchase.id,
  );
  const notice = TestBed.inject(FinanceSaveNotice);
  let release!: (value: boolean) => void;
  const flush = new Promise<boolean>((resolve) => {
    release = resolve;
  });

  flushBeforeChange.mockReturnValueOnce(flush);
  const archive = [...host.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Archive purchase',
  );

  archive!.click();
  expect(flushBeforeChange).toHaveBeenCalledOnce();

  fixture.destroy();
  release(false);

  await vi.waitFor(() => expect(notice.message()).toBe('Your change wasn’t saved. Try again in Household.'));
});

it('shows ordered categories, exact subtotals and an uncategorized label for an unknown key', async () => {
  const items = [
    { ...purchase.items[0], quantity: '1.5' },
    { id: crypto.randomUUID(), name: 'Carrots', quantity: '1', done: false },
    { id: crypto.randomUUID(), name: 'Special', quantity: '1', category: 'future-goods', done: false },
  ];
  const row = { ...purchase, items };
  const { host, render } = await setup({ ...createHouseholdLedger('MXN', owner), plannedPurchases: [row] }, row.id);

  expect([...host.querySelectorAll('.workspace-shopping-category h2')].map((heading) => heading.textContent)).toEqual([
    'Fruit and vegetables',
    'Pantry',
    'Uncategorized',
  ]);

  expect(host.querySelector('#purchase-category-produce')?.parentElement?.textContent).not.toContain('$');
  expect(host.querySelector('#purchase-category-pantry')?.parentElement?.textContent).toContain('$67.50');

  host.querySelector<HTMLButtonElement>('[aria-label="Edit Special"]')!.click();

  await render();

  const category = host.querySelector<HTMLSelectElement>('#household-purchase-item-category')!;

  expect(category.labels?.[0].textContent?.trim()).toBe('Category');
  expect(category.value).toBe('future-goods');
  expect(category.selectedOptions[0].textContent).toBe('Uncategorized');
});
