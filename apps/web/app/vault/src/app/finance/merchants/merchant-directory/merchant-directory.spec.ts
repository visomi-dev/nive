import { LOCALE_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { localCalendarDate, maxMerchantLinks, merchantMatcher, type MerchantExpense } from '@nive/finance';
import { vi } from 'vitest';

import { ExpenseMerchant } from '../expense-merchant/expense-merchant';
import { MerchantEditor } from '../merchant-editor/merchant-editor';
import { MerchantPicker } from '../merchant-picker/merchant-picker';
import { merchantExpenseSuggestion, merchantReviewGroups, quarterEnd, type MerchantSave } from '../merchant-view';

import { MerchantDirectory } from './merchant-directory';

const active = { id: '10000000-0000-4000-8000-000000000001', name: 'Synthetic shop', aliases: ['Receipt name'] };
const archived = { id: '10000000-0000-4000-8000-000000000002', name: 'Old shop', archived: true as const };
const other = { id: '10000000-0000-4000-8000-000000000003', name: 'Closed shop', archived: true as const };

function expense(patch: Partial<MerchantExpense>): MerchantExpense {
  return {
    id: crypto.randomUUID(),
    date: localCalendarDate(),
    label: 'Synthetic expense',
    currency: 'MXN',
    amountMinor: '1000',
    ...patch,
  };
}

function button(host: ParentNode, label: string) {
  return [...host.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label)!;
}

function enter(host: HTMLElement, selector: string, value: string) {
  const input = host.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;

  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

it('ranks by the selected currency and keeps archived purchases and voided expenses readable', async () => {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(MerchantDirectory);
  const host = fixture.nativeElement as HTMLElement;
  const purchase = expense({
    merchantId: archived.id,
    items: [{ name: 'Synthetic item', quantity: '0.25', amountMinor: '900' }],
  });
  const voided = expense({ merchantId: archived.id, label: 'Voided purchase', amountMinor: '9999', voided: true });
  const save = vi.fn<MerchantSave>();

  fixture.componentRef.setInput('space', 'personal');
  fixture.componentRef.setInput('save', save);
  fixture.componentRef.setInput('visible', true);
  fixture.componentRef.setInput('currency-display', 'symbol');
  fixture.componentRef.setInput('directory', {
    merchants: [active, archived, other],
    currencies: ['MXN', 'USD'],
    expenses: [expense({ merchantId: active.id, amountMinor: '4000', currency: 'USD' }), purchase, voided],
  });

  await fixture.whenStable();

  const list = host.querySelector('ul[aria-label="Merchants"]')!;

  expect(list.firstElementChild?.textContent).toContain('Old shop');
  expect(list.firstElementChild?.textContent).toContain('1 purchase');
  expect(list.firstElementChild?.textContent).toContain('Archived');
  expect(host.querySelector('details:not([open])')?.textContent).toContain('Closed shop');
  expect(host.querySelector('a[href="/personal/merchants/add"]')).toBeNull();

  enter(host, '.merchant-currency select', 'USD');

  await fixture.whenStable();

  expect(list.firstElementChild?.textContent).toContain('Synthetic shop');
  expect(list.textContent).not.toContain('Old shop');

  fixture.componentRef.setInput('editable', true);
  fixture.componentRef.setInput('screen', 'detail');
  fixture.componentRef.setInput('fragment', archived.id);
  enter(host, '.merchant-currency select', 'MXN');

  await fixture.whenStable();

  expect(host.querySelector('.merchant-total p')?.textContent?.trim()).toBe('MX$10');
  expect(host.textContent).toContain('Synthetic item');
  expect(host.textContent).toContain('× 0.25');
  expect(host.querySelectorAll('a .line-through')[0].textContent).toContain('Voided purchase');
  expect(host.querySelector(`a[href="/personal/movements/detail#${voided.id}"]`)).not.toBeNull();
});

it.each([false, true])('shows saved names and identification once when editable is %s', async (editable) => {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(MerchantDirectory);
  const host = fixture.nativeElement as HTMLElement;

  fixture.componentRef.setInput('space', 'personal');
  fixture.componentRef.setInput('save', vi.fn<MerchantSave>());
  fixture.componentRef.setInput('visible', true);
  fixture.componentRef.setInput('screen', 'detail');
  fixture.componentRef.setInput('fragment', active.id);
  fixture.componentRef.setInput('editable', editable);
  fixture.componentRef.setInput('directory', { merchants: [active], currencies: [], expenses: [] });

  await fixture.whenStable();

  const disclosures = [...host.querySelectorAll('summary')].filter(
    (summary) => summary.textContent?.trim() === 'Names and identification',
  );

  expect(disclosures).toHaveLength(1);
  expect(disclosures[0].parentElement?.textContent).toContain('Receipt name');
  expect(host.querySelector('.month-list strong')?.textContent?.trim()).toBe('0');
});

it('shows zero months through the current month and all months of a past quarter', async () => {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(MerchantDirectory);
  const host = fixture.nativeElement as HTMLElement;

  fixture.componentRef.setInput('space', 'household');
  fixture.componentRef.setInput('save', vi.fn<MerchantSave>());
  fixture.componentRef.setInput('visible', true);
  fixture.componentRef.setInput('screen', 'unlinked');
  fixture.componentRef.setInput('directory', {
    merchants: [],
    currencies: ['MXN'],
    expenses: [expense({ date: '2024-05-14', amountMinor: '4900' })],
  });

  await fixture.whenStable();

  const amounts = () => [...host.querySelectorAll('.month-list strong')].map((item) => item.textContent?.trim());
  const monthCount = ((Number(localCalendarDate().slice(5, 7)) - 1) % 3) + 1;

  expect(amounts()).toEqual(Array<string>(monthCount).fill('$0'));

  host.querySelector<HTMLButtonElement>('button[aria-label="Earlier period"]')?.click();

  await fixture.whenStable();

  expect(amounts()).toEqual(['$0', '$49', '$0']);
  expect(host.querySelector('.merchant-total p')?.textContent?.trim()).toBe('$49');
});

it('uses the currency context supplied by the ledger while showing USD', async () => {
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: LOCALE_ID, useValue: 'es' }] });
  const fixture = TestBed.createComponent(MerchantDirectory);
  const host = fixture.nativeElement as HTMLElement;
  const directory = {
    merchants: [active],
    expenses: [expense({ merchantId: active.id, currency: 'USD', amountMinor: '153600' })],
  };

  fixture.componentRef.setInput('space', 'personal');
  fixture.componentRef.setInput('save', vi.fn<MerchantSave>());
  fixture.componentRef.setInput('visible', true);
  fixture.componentRef.setInput('screen', 'detail');
  fixture.componentRef.setInput('fragment', active.id);
  fixture.componentRef.setInput('directory', { ...directory, currencies: ['USD'] });

  const total = () => host.querySelector('.merchant-total p')?.textContent?.trim().replaceAll('\u00a0', ' ');

  await fixture.whenStable();

  expect(total()).toBe('$1,536');

  fixture.componentRef.setInput('currency-display', 'symbol');

  await fixture.whenStable();

  expect(total()).toBe('USD 1,536');
});

it('commits a merge only after confirmation and returns to the surviving merchant', async () => {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(MerchantDirectory);
  const host = fixture.nativeElement as HTMLElement;
  const save = vi.fn<MerchantSave>().mockResolvedValue();
  const data = { merchants: [active, archived], currencies: ['MXN'], expenses: [] };

  fixture.componentRef.setInput('space', 'household');
  fixture.componentRef.setInput('save', save);
  fixture.componentRef.setInput('visible', true);
  fixture.componentRef.setInput('screen', 'detail');
  fixture.componentRef.setInput('fragment', archived.id);
  fixture.componentRef.setInput('editable', true);
  fixture.componentRef.setInput('directory', data);

  await fixture.whenStable();

  expect(host.querySelector('.merchant-currency select')).toBeNull();
  enter(host, 'details select', active.id);

  await fixture.whenStable();

  const dialog = host.querySelector('dialog')!;

  // The unit test DOM does not implement the native dialog methods.
  dialog.showModal = () => dialog.setAttribute('open', '');
  dialog.close = () => {
    dialog.removeAttribute('open');
    dialog.dispatchEvent(new Event('close'));
  };

  button(host, 'Review merge').click();

  await fixture.whenStable();

  expect(dialog.open).toBe(true);

  expect(dialog.textContent).toContain('Amounts and items stay the same.');
  expect(save).not.toHaveBeenCalled();
  button(dialog, 'Merge merchants').click();

  await fixture.whenStable();

  expect(save).toHaveBeenCalledWith(
    { kind: 'merge', merchantId: archived.id, intoMerchantId: active.id },
    archived.id,
    data,
    undefined,
  );

  expect(navigate).toHaveBeenCalledWith(['/household/merchants', 'detail'], {
    fragment: active.id,
    queryParamsHandling: 'preserve',
  });
});

it('keeps the identification closed, rejects an invalid RFC and accepts normalized RFCs', async () => {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(MerchantEditor);
  const host = fixture.nativeElement as HTMLElement;
  const changed = vi.fn();

  fixture.componentRef.setInput('merchant', {
    ...active,
    identifications: [{ country: 'MX', type: 'RFC', number: 'ABC010101AB1' }],
  });

  fixture.componentRef.setInput('cancel-path', '/personal/merchants');
  fixture.componentInstance.changed.subscribe(changed);

  await fixture.whenStable();

  expect(host.querySelector('details')?.open).toBe(false);
  const number = 'fieldset input[maxlength="64"]';

  enter(host, number, 'fake');
  host.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));

  await fixture.whenStable();

  expect(host.querySelector('[role="alert"]')?.textContent).toBe('Enter a valid RFC.');
  expect(changed).not.toHaveBeenCalled();

  enter(host, number, ' abc010101ab1 ');
  host.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));

  await fixture.whenStable();

  expect(changed).toHaveBeenCalledWith({
    kind: 'edit',
    merchantId: active.id,
    changes: {
      name: active.name,
      aliases: active.aliases,
      identifications: [{ country: 'MX', type: 'RFC', number: 'ABC010101AB1' }],
    },
  });
});

it('offers suggestions without selecting one until the person confirms', async () => {
  const fixture = TestBed.createComponent(ExpenseMerchant);
  const host = fixture.nativeElement as HTMLElement;
  const selected = vi.fn();

  fixture.componentRef.setInput('prefix', 'synthetic-merchant');
  fixture.componentRef.setInput('merchants', [active, archived]);
  fixture.componentRef.setInput('description', 'Receipt name');
  fixture.componentInstance.selection.subscribe(selected);

  await fixture.whenStable();

  expect(host.textContent).toContain('Is this from Synthetic shop?');
  expect(host.textContent).toContain('another name');
  expect(selected).not.toHaveBeenCalled();
  button(host, 'Yes, link it').click();

  await fixture.whenStable();

  expect(selected).toHaveBeenCalledWith({ merchantId: active.id });
  expect(host.textContent).not.toContain('Is this from');
});

it('renders picker results only when opened and searches active aliases', async () => {
  const fixture = TestBed.createComponent(MerchantPicker);
  const host = fixture.nativeElement as HTMLElement;
  const picked = vi.fn();

  fixture.componentRef.setInput('prefix', 'synthetic-merchant');
  fixture.componentRef.setInput('merchants', [active, archived]);
  fixture.componentInstance.picked.subscribe(picked);

  await fixture.whenStable();

  const dialog = host.querySelector('dialog')!;

  dialog.showModal = () => dialog.setAttribute('open', '');
  dialog.close = () => {
    dialog.removeAttribute('open');
    dialog.dispatchEvent(new Event('close'));
  };

  expect(host.querySelector('ul')).toBeNull();

  fixture.componentInstance.open();

  await fixture.whenStable();

  enter(host, 'input[type="search"]', 'Receipt name');

  await fixture.whenStable();

  expect(host.querySelector('ul')?.textContent).not.toContain(archived.name);

  button(host, active.name).click();

  await fixture.whenStable();

  expect(dialog.open).toBe(false);
  expect(picked).toHaveBeenCalledWith({ merchantId: active.id });
});

it('uses unique issuer identification and limits review groups to the shared limit', () => {
  const identifier = { country: 'MX', type: 'RFC', number: 'ABC010101AB1' };
  const shop = { ...active, identifications: [identifier] };
  const issuer = { name: 'Synthetic issuer', rfc: identifier.number };

  expect(merchantExpenseSuggestion(merchantMatcher([shop]), 'An expense', issuer)).toEqual({
    merchantId: active.id,
    reason: 'exact',
  });

  expect(
    merchantExpenseSuggestion(merchantMatcher([shop, { ...shop, ...other, archived: undefined }]), 'An expense', issuer)
      ?.reason,
  ).toBe('shared_identification');

  const matches = Array.from({ length: maxMerchantLinks + 1 }, () => expense({ label: 'Receipt name' }));
  const groups = merchantReviewGroups(
    [...matches, expense({ label: 'Receipt name', voided: true })],
    [active, archived],
  );

  expect(groups.map(({ purchases, amountMinor }) => [purchases, amountMinor])).toEqual([
    [maxMerchantLinks, '100000'],
    [1, '1000'],
  ]);

  expect(quarterEnd('2026-04')).toBe('2026-06-30');
});
