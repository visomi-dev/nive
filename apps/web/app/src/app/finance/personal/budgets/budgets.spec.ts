import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { addAccount, emptyLedger, setBudget, type Ledger } from '@nive/finance';

import { VaultWorkspace } from '../../../db/vault-workspace';
import { LedgerChanges } from '../ledger-changes';
import { LedgerStore } from '../ledger-store';

import { Budgets } from './budgets';

const ready = () => true;
const guardReady = () => ready;

it('saves an open edit to its original period when the local date rolls into the next month', async () => {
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
    const ledger = signal(setBudget(setBudget(account, june), july));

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

    host.querySelector<HTMLButtonElement>('[aria-label="Budget lines"] button')!.click();

    await fixture.whenStable();

    const input = host.querySelector<HTMLInputElement>('#budget-amount')!;

    expect(input.value).toBe('50.00');
    input.value = '65.00';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    vi.setSystemTime(new Date(2026, 6, 1));
    window.dispatchEvent(new Event('focus'));

    await fixture.whenStable();

    expect(host.querySelector('[aria-label="Budget lines"]')?.textContent).toMatch(/MXN\s90\.00/);
    expect(input.value).toBe('65.00');
    input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await fixture.whenStable();

    expect(ledger().budgets).toEqual([
      july,
      {
        accountId,
        category: 'Books',
        periodKind: 'monthly',
        periodStart: '2026-06-01',
        limitMinor: '6500',
        basisMonths: june.basisMonths,
      },
    ]);
  } finally {
    vi.useRealTimers();
  }
});
