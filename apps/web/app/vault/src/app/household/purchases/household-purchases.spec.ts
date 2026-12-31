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

it('moves the final unchecked item to the cart and focuses the visible add button', async () => {
  const { host, render } = await setup(
    { ...createHouseholdLedger('MXN', owner), plannedPurchases: [purchase] },
    purchase.id,
  );

  const tick = host.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')!;
  const add = host.querySelector<HTMLButtonElement>('.shopping-add')!;
  const scroll = document.createElement('main');

  scroll.dataset['slot'] = 'page-scroll';

  vi.spyOn(tick, 'closest').mockReturnValue(scroll);
  vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 640));
  vi.spyOn(tick, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 240, 320, 56));
  vi.spyOn(add, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 240, 320, 44));

  const focus = vi.spyOn(add, 'focus');

  expect(host.querySelector('button[aria-label="Edit Beans"]')).not.toBeNull();

  tick.click();

  await render();

  const checked = host.querySelector<HTMLButtonElement>(
    'section[aria-labelledby="household-purchase-cart"] button[aria-pressed="true"]',
  );

  expect(host.querySelector('ul[aria-label="Items"] li:last-child')?.textContent).toContain('Add item');
  expect(checked?.textContent).toContain('Beans');
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(document.activeElement).toBe(add);
  expect(host.textContent).toContain('All set');
});

it.each([
  { done: false, tick: 1, next: 2, delta: 0 },
  { done: false, tick: 2, next: 1, delta: -56 },
  { done: true, tick: 0, next: 1, delta: 56 },
])('follows item $tick with item $next in the same section (checked: $done)', async ({ done, tick, next, delta }) => {
  const items = ['Beans', 'Apples', 'Limes'].map((name) => ({
    ...purchase.items[0],
    id: crypto.randomUUID(),
    name,
    done,
  }));
  const { host, render } = await setup(
    { ...createHouseholdLedger('MXN', owner), plannedPurchases: [{ ...purchase, items }] },
    purchase.id,
  );
  const buttons = host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]');
  const trigger = buttons[tick];
  const replacement = buttons[next];
  const scrollBy = vi.fn();
  const scroll = Object.assign(document.createElement('main'), { scrollBy });

  vi.spyOn(trigger, 'closest').mockReturnValue(scroll);
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 240, 320, 56));
  vi.spyOn(replacement, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 240 + delta, 320, 56));

  const focus = vi.spyOn(replacement, 'focus');

  trigger.click();

  await render();

  expect(document.activeElement).toBe(replacement);
  expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });

  if (delta === 0) {
    expect(scrollBy).not.toHaveBeenCalled();
  } else {
    expect(scrollBy).toHaveBeenCalledExactlyOnceWith({ top: delta, behavior: 'instant' });
  }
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

    const cart = host.querySelector('section[aria-labelledby="household-purchase-cart"]');

    expect(cart?.textContent).toContain('Beans');
    expect(cart?.querySelector('button')).toBeNull();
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
