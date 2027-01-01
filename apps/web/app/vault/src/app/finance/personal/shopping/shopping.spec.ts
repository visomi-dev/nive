import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { addAccount, emptyLedger, postMovement, setBudget, voidMovement } from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerStore } from '../ledger-store';
import { localDate } from '../ledger-view';

import { Shopping } from './shopping';

const ready = () => true;
const guardReady = () => ready;

it('saves pending items and a backdated purchase, then restores pending items when the movement is void', async () => {
  const accountId = '10000000-0000-4000-8000-000000000001';
  const date = localDate();
  const ledger = signal(
    setBudget(addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }), {
      accountId,
      month: date.slice(0, 7),
      category: 'Books',
      limitMinor: '5000',
      basisMonths: [],
    }),
  );

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      LedgerChanges,
      {
        provide: LedgerStore,
        useValue: {
          ledger,
          guardReady,
          update: async (apply: (before: ReturnType<typeof ledger>) => ReturnType<typeof ledger>) => {
            ledger.update(apply);
          },
        },
      },
      { provide: VaultWorkspace, useValue: { canWriteObject: () => true, privateResource: { pending: () => false } } },
    ],
  });

  const fixture = TestBed.createComponent(Shopping);
  const host = fixture.nativeElement as HTMLElement;
  const input = (id: string) => host.querySelector<HTMLInputElement>(`#${id}`)!;
  const enter = (id: string, value: string) => {
    input(id).value = value;
    input(id).dispatchEvent(new Event('input', { bubbles: true }));
  };
  const button = (name: string, within = host) =>
    [...within.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent?.trim() === name)!;
  const submit = async (id: string) => {
    input(id).form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await fixture.whenStable();
  };

  await fixture.whenStable();

  enter('shopping-create-name', 'Synthetic shopping');
  host.querySelector<HTMLSelectElement>('#shopping-create-account')!.value = accountId;
  enter('shopping-create-category', 'Books');

  await submit('shopping-create-name');

  const list = host.querySelector('article')!;

  expect(list.querySelector('h2')).toBe(document.activeElement);
  expect(host.querySelector('#shopping-create-category')?.getAttribute('list')).toBe('shopping-categories');
  expect(list.textContent).toMatch(/\$50 available/);
  expect(list.textContent).not.toContain('Estimate');

  button('Add item', list).click();

  await fixture.whenStable();

  expect(input('shopping-item-name')).toBe(document.activeElement);

  enter('shopping-item-name', 'Bookmark');

  await submit('shopping-item-name');

  expect(list.textContent).toContain('1 item has no estimate');
  expect(list.textContent).toMatch(/\$50 available/);
  expect(list.textContent).not.toMatch(/Estimated|Your estimate is/);

  button('Add item', list).click();

  await fixture.whenStable();

  enter('shopping-item-name', 'Notebook');
  enter('shopping-item-estimate', '12');

  await submit('shopping-item-name');

  expect(list.textContent).toContain('1 item has no estimate');
  expect(list.textContent).not.toMatch(/Estimated|Your estimate is/);

  expect(list.querySelector('.workspace-shopping-category')).toBeNull();

  const bookmark = [...list.querySelectorAll('li')].find((item) => item.textContent?.includes('Bookmark'))!;

  bookmark.querySelector<HTMLButtonElement>('button')!.click();

  await fixture.whenStable();

  expect(input('shopping-item-name').value).toBe('Bookmark');
  expect(input('shopping-item-name')).toBe(document.activeElement);

  const category = host.querySelector<HTMLSelectElement>('#shopping-item-category')!;

  expect(category.labels?.[0].textContent?.trim()).toBe('Category');
  expect(category.value).toBe('automatic');
  category.value = 'produce';

  await submit('shopping-item-name');

  const produceHeading = list.querySelector('.workspace-shopping-category h3');

  expect(produceHeading?.textContent).toBe('Fruit and vegetables');
  expect(produceHeading?.parentElement?.querySelector('span')).toBeNull();
  expect(ledger().shoppingLists?.[0].items[0].category).toBe('produce');

  const editBookmark = () =>
    [...list.querySelectorAll('li')]
      .find((item) => item.textContent?.includes('Bookmark'))!
      .querySelector<HTMLButtonElement>('button')!
      .click();

  editBookmark();

  await fixture.whenStable();

  host.querySelector<HTMLSelectElement>('#shopping-item-category')!.value = 'automatic';

  await submit('shopping-item-name');

  expect(ledger().shoppingLists?.[0].items[0]).not.toHaveProperty('category');
  expect(list.querySelector('.workspace-shopping-category')).toBeNull();

  editBookmark();

  await fixture.whenStable();

  const removeBookmark = [...list.querySelectorAll('button')].find((entry) =>
    entry.textContent?.trimStart().startsWith('Remove item'),
  )!;

  removeBookmark.click();

  await fixture.whenStable();

  expect(list.textContent).toMatch(/Estimated \$12/);
  expect(list.textContent).toMatch(/Your estimate is \$38 under what’s available/);
  expect(ledger().movements).toEqual([]);

  button('Record purchase', list).click();

  await fixture.whenStable();

  const checkbox = list.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

  expect(checkbox.checked).toBe(true);
  expect(input('shopping-purchase-date').value).toBe(date);
  expect(input('shopping-purchase-amount')).toBe(document.activeElement);

  enter('shopping-purchase-amount', '10.50');
  enter('shopping-purchase-date', '2024-01-05');

  await submit('shopping-purchase-amount');

  expect(host.querySelector('[role="status"]')?.textContent).toBe('Purchase recorded.');
  expect(list.querySelector('h2')).toBe(document.activeElement);
  expect(list.querySelector('a')?.getAttribute('href')).toBe('/personal#personal-movements');
  expect(ledger().movements).toMatchObject([{ movement: { date: '2024-01-05', amountMinor: '1050' } }]);

  button('Add item', list).click();

  await fixture.whenStable();

  enter('shopping-item-name', 'Notebook');

  await fixture.whenStable();

  expect(input('shopping-item-estimate').value).toBe('');
  expect(list.querySelector<HTMLDataListElement>('#shopping-item-suggestions')?.options[0].value).toBe('Notebook');

  button('Cancel', list).click();
  ledger.update((current) =>
    postMovement(
      current,
      '10000000-0000-4000-8000-000000000002',
      { accountId, kind: 'expense', date, amountMinor: '6000', note: '' },
      'Books',
    ),
  );

  await fixture.whenStable();

  expect(list.textContent).toMatch(/Over budget by \$10/);
  expect(list.textContent).not.toContain('Estimate');

  ledger.update((current) => voidMovement(current, current.movements[0].id));

  await fixture.whenStable();

  expect(list.querySelector('[aria-label="Pending items"]')?.textContent).toContain('Notebook');
  expect(list.textContent).toMatch(/Estimated \$12/);
  expect(list.textContent).toMatch(/Your estimate is \$22 over what’s available/);
  expect(list.querySelector('a')).toBeNull();
});

it.each([
  ['shopping_list_limit', 'Your space can hold up to 100 shopping lists, including archived lists.'],
  ['shopping_item_limit', 'A shopping list can hold up to 200 items, including purchased items.'],
])('shows a specific message for %s', (code, message) => {
  expect(ledgerChangeError(new Error(code))).toBe(message);
});
