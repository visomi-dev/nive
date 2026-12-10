import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { addAccount, emptyLedger, setBudget, type Ledger } from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { LedgerChanges } from '../ledger-changes';
import { LedgerStore } from '../ledger-store';

import { Budgets } from './budgets';

const ready = () => true;
const guardReady = () => ready;

it.each(['edit', 'new draft'])('saves an open %s to its original period after a month rollover', async (mode) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 5, 30, 23, 59));

  try {
    const accountId = '10000000-0000-4000-8000-000000000001';
    const june = { accountId, month: '2026-06', category: 'Books', limitMinor: '5000', basisMonths: ['2026-05'] };
    const july = { accountId, month: '2026-07', category: 'Books', limitMinor: '9000', basisMonths: ['2026-06'] };
    const account = addAccount(emptyLedger(), accountId, {
      name: 'Synthetic cash',
      currency: 'MXN',
      openingMinor: '0',
    });
    const editing = mode === 'edit';
    const ledger = signal(setBudget(editing ? setBudget(account, june) : account, july));

    TestBed.configureTestingModule({
      providers: [
        LedgerChanges,
        {
          provide: LedgerStore,
          useValue: {
            ledger,
            guardReady,
            update: async (apply: (before: Ledger) => Ledger) => ledger.update(apply),
          },
        },
        {
          provide: VaultWorkspace,
          useValue: { canWriteObject: () => true, privateResource: { pending: () => false } },
        },
      ],
    });

    const fixture = TestBed.createComponent(Budgets);
    const host = fixture.nativeElement as HTMLElement;

    await fixture.whenStable();

    if (editing) {
      host.querySelector<HTMLButtonElement>('[aria-label="Budget lines"] button')!.click();

      await fixture.whenStable();
    }

    const input = host.querySelector<HTMLInputElement>('#budget-amount')!;
    const form = input.form!;
    const description = host.querySelector(`#${form.getAttribute('aria-describedby')}`);

    expect(input.value).toBe(editing ? '50.00' : '');
    input.value = '65.00';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    vi.setSystemTime(new Date(2026, 6, 1));
    window.dispatchEvent(new Event('focus'));

    await fixture.whenStable();

    expect(host.querySelector('[aria-label="Budget lines"]')?.textContent).toMatch(/MXN\s90\.00/);
    expect(description?.textContent?.trim()).toBe('This budget covers Jun 1, 2026 to Jun 30, 2026.');
    expect(input.value).toBe('65.00');

    if (!editing) {
      const accountInput = host.querySelector<HTMLSelectElement>('#budget-account')!;
      const categoryInput = host.querySelector<HTMLInputElement>('#budget-category')!;

      accountInput.value = accountId;
      accountInput.dispatchEvent(new Event('change', { bubbles: true }));
      categoryInput.value = 'Books';
      categoryInput.dispatchEvent(new Event('input', { bubbles: true }));
    }

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await fixture.whenStable();

    expect(ledger().budgets).toEqual([
      july,
      {
        accountId,
        category: 'Books',
        periodKind: 'monthly',
        periodStart: '2026-06-01',
        limitMinor: '6500',
        basisMonths: editing ? june.basisMonths : [],
      },
    ]);

    expect(description?.textContent?.trim()).toBe('This budget covers Jul 1, 2026 to Jul 31, 2026.');
  } finally {
    vi.useRealTimers();
  }
});
