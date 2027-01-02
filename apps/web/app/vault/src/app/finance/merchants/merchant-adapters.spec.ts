import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { addAccount, emptyLedger, postMovement, type Ledger } from '@nive/finance';
import { createHouseholdLedger, type HouseholdLedger } from '@nive/household';
import { vi } from 'vitest';

import { MerchantDirectory } from './merchant-directory/merchant-directory';
import { householdMerchantDirectory, personalMerchantDirectory } from './merchant-adapters';
import { copyMerchantChoice, copyMerchantOption } from './merchant-view';

const merchant = { id: '10000000-0000-4000-8000-000000000001', name: 'Synthetic shop' };
const amountMinor = '1234';
const date = '2026-11-29';

it('keeps each adapter’s currency and uses the existing expense records', () => {
  const cash = crypto.randomUUID();
  const euro = crypto.randomUUID();
  const owner = crypto.randomUUID();
  const base = addAccount(
    addAccount(emptyLedger(), cash, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }),
    euro,
    {
      name: 'Synthetic euro account',
      currency: 'EUR',
      openingMinor: '0',
    },
  );
  const movementId = crypto.randomUUID();
  const personal = postMovement(base, movementId, {
    kind: 'expense',
    accountId: euro,
    amountMinor,
    date,
    note: merchant.name,
  });
  const household: HouseholdLedger = {
    ...createHouseholdLedger('USD', { id: owner, name: 'Synthetic owner' }),
    expenses: [
      { id: crypto.randomUUID(), date, amountMinor, payerId: owner, description: 'Synthetic Household expense' },
    ],
  };

  expect(personalMerchantDirectory(personal)).toMatchObject({
    currencies: ['MXN', 'EUR'],
    merchants: [],
    expenses: [{ currency: 'EUR', id: movementId, amountMinor, label: merchant.name }],
  });

  expect(householdMerchantDirectory(household)).toMatchObject({
    currencies: ['USD'],
    merchants: [],
    expenses: [{ currency: 'USD', amountMinor, label: 'Synthetic Household expense' }],
  });
});

it.each(['personal', 'household'])(
  'shows an empty directory and keeps existing merchants read-only without write access in %s',
  async (space) => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(MerchantDirectory);
    const host = fixture.nativeElement as HTMLElement;
    const save = vi.fn();
    const data =
      space === 'personal'
        ? personalMerchantDirectory(emptyLedger())
        : householdMerchantDirectory(
            createHouseholdLedger('MXN', { id: crypto.randomUUID(), name: 'Synthetic owner' }),
          );

    fixture.componentRef.setInput('space', space);
    fixture.componentRef.setInput('save', save);
    fixture.componentRef.setInput('editable', false);
    fixture.componentRef.setInput('directory', data);

    await fixture.whenStable();

    expect(host.querySelector('h1')?.textContent?.trim()).toBe('Merchants');
    expect(host.textContent).not.toContain('Add merchant');

    const personal: Ledger = { ...emptyLedger(), merchants: [merchant] };

    fixture.componentRef.setInput(
      'directory',
      space === 'personal' ? personalMerchantDirectory(personal) : { ...data, merchants: [merchant] },
    );

    await fixture.whenStable();

    expect(host.querySelector(`a[href="/${space}/merchants/detail#${merchant.id}"]`)?.textContent).toContain(
      merchant.name,
    );

    expect(host.textContent).not.toContain('Add merchant');
    expect(navigate).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  },
);

it('requires a choice per copied expense and accepts only destination merchants or a name', () => {
  expect(copyMerchantChoice([merchant], undefined, undefined)).toBeUndefined();
  expect(copyMerchantChoice([merchant], 'none', undefined)).toBeNull();
  expect(copyMerchantChoice([merchant], 'new', '  ')).toBeUndefined();
  expect(copyMerchantChoice([merchant], 'new', '  Synthetic copy  ')).toEqual({ name: 'Synthetic copy' });
  expect(copyMerchantChoice([merchant], merchant.id, undefined)).toEqual({ merchantId: merchant.id });
  expect(copyMerchantChoice([merchant], crypto.randomUUID(), undefined)).toBeUndefined();
});

it('defaults an unlinked source to no merchant and leaves a linked source undecided', () => {
  expect(copyMerchantOption(undefined, false)).toBe('none');
  expect(copyMerchantOption(undefined, true)).toBe('');
  expect(copyMerchantOption('none', true)).toBe('none');
  expect(copyMerchantOption(merchant.id, false)).toBe(merchant.id);
});
