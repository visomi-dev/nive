import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import {
  accountAmounts,
  addAccount,
  applyImportReconciliation,
  emptyLedger,
  importReconciliationPlanDigest,
  postMovement,
  type ImportBatch,
  type ImportGroup,
  type ImportRow,
} from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';

import { FinanceSaveNotice } from '../../finance-save-notice';
import { LedgerDay } from '../ledger-day';
import { formatLedgerMoney } from '../ledger-view';

import { ImportReview, type ApprovedImport } from './import-review';

const selector = 'input[type=checkbox][aria-describedby=import-preserve-payments-help]';

function formatReviewBalance(minor: bigint): string {
  return formatLedgerMoney(minor.toString(), 'MXN', 'en', 'own').replace('-', '−');
}

async function clickReviewButton(fixture: ComponentFixture<ImportReview>, name: string): Promise<void> {
  const control = await vi.waitFor(() => {
    fixture.detectChanges();

    const match = fixture.debugElement
      .queryAll(By.css('button'))
      .find(({ nativeElement }) => (nativeElement as HTMLButtonElement).textContent?.trim() === name);

    expect((match?.nativeElement as HTMLButtonElement | undefined)?.disabled).toBe(false);

    return match!;
  });

  control.triggerEventHandler('click', { isTrusted: true, preventDefault: vi.fn() });

  await fixture.whenStable();
}

async function reviewBatch(fixture: ComponentFixture<ImportReview>, invoiceCount: number): Promise<void> {
  const element = fixture.nativeElement as HTMLElement;

  for (let index = 0; index < invoiceCount; index++) {
    expect(element.querySelector('#import-invoice-progress')?.textContent?.trim()).toBe(
      `Invoice ${index + 1} of ${invoiceCount}`,
    );

    expect(element.querySelector(selector)).toBeNull();

    const skip = await vi.waitFor(() => {
      fixture.detectChanges();

      const radio = [...element.querySelectorAll<HTMLInputElement>('input[type=radio]')].find((input) =>
        input.labels?.[0].textContent?.includes('Nothing from this invoice is saved'),
      );

      expect(radio).toBeDefined();

      return radio!;
    });

    skip.click();

    await clickReviewButton(fixture, index === invoiceCount - 1 ? 'Review bank statement' : 'Next invoice');
  }

  expect(element.querySelector(selector)).toBeNull();

  await clickReviewButton(fixture, 'Review all');

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(element.querySelector('h2')?.textContent?.trim()).toBe('Review before saving');
  });
}

function paymentGroup(
  funding: string,
  debt: string,
  count: number,
  invoice = false,
  future = false,
): { group: ImportGroup; invoiceCount: number } {
  const row: ImportRow = {
    source: { format: 'csv', row: 2 },
    kind: 'transfer',
    date: future ? '2027-01-20' : '2027-01-12',
    currency: 'MXN',
    amountMinor: '725',
    note: 'Synthetic payment',
    category: null,
    needsReview: false,
    transfer: { side: 'debit', counterpartyAccountId: debt },
  };
  const rows = Array.from({ length: count }, (_, index): ImportRow => ({
    ...row,
    date: index === 0 ? row.date : '2026-01-12',
    source: { format: 'csv', row: index + 2 },
  }));
  const invoices = invoice
    ? rows.map(({ transfer: _transfer, ...entry }): ImportRow => ({
        ...entry,
        kind: 'expense',
        source: { format: 'cfdi', reference: crypto.randomUUID() },
        cfdi: { type: 'standalone' },
      }))
    : [];

  return {
    group: { account: { id: funding }, rows: [...invoices, ...rows], budgets: [] },
    invoiceCount: invoices.length,
  };
}

it.each([
  { scenario: 'unchecked', checked: false, fundingMinor: '10000', debtMinor: '-20000', count: 1 },
  { scenario: 'checked', checked: true, fundingMinor: '10000', debtMinor: '-20000', count: 1 },
  { scenario: 'signed balances', checked: true, fundingMinor: '-5000', debtMinor: '2500', count: 2 },
  {
    scenario: 'invoices and statement rows',
    checked: true,
    fundingMinor: '-5000',
    debtMinor: '2500',
    count: 2,
    invoice: true,
  },
  {
    scenario: 'future payment only',
    checked: false,
    fundingMinor: '10000',
    debtMinor: '-20000',
    count: 1,
    future: true,
  },
])(
  'reviews debt payments once on confirmation ($scenario)',
  async ({ checked, fundingMinor, debtMinor, count, invoice, future }) => {
    const today = '2027-01-19';

    TestBed.configureTestingModule({
      providers: [
        FinanceSaveNotice,
        { provide: Session, useValue: { operationVersion: signal(0) } },
        { provide: LedgerDay, useValue: { today: signal(today) } },
      ],
    });
    const funding = crypto.randomUUID();
    const debt = crypto.randomUUID();
    const accounts = addAccount(
      addAccount(emptyLedger(), funding, {
        name: 'Synthetic checking',
        currency: 'MXN',
        openingMinor: (BigInt(fundingMinor) + 2100n).toString(),
      }),
      debt,
      {
        name: 'Synthetic card',
        currency: 'MXN',
        openingMinor: debtMinor,
        profile: {
          kind: 'debt',
          subtype: 'credit_card',
          minimumPaymentMinor: '100',
          paymentDay: 15,
          statementCutDay: 20,
          annualRateBps: 0,
        },
      },
    );
    const ledger = postMovement(accounts, crypto.randomUUID(), {
      kind: 'expense',
      accountId: funding,
      amountMinor: '2100',
      date: '2026-03-18',
      note: 'Synthetic expense',
    });
    const { group, invoiceCount } = paymentGroup(funding, debt, count, invoice, future);
    const batch: ImportBatch = { requestId: crypto.randomUUID(), groups: [group] };
    const options = group.rows.map((_, index) => ({
      position: { group: 1, row: index + 1 },
      movementId: crypto.randomUUID(),
    }));
    const fixture = TestBed.createComponent(ImportReview);
    const approved = vi.fn<(approval: ApprovedImport) => void>();

    fixture.componentRef.setInput('batch', batch);
    fixture.componentRef.setInput('before', ledger);
    fixture.componentRef.setInput('options', options);
    fixture.componentInstance.approved.subscribe(approved);

    await fixture.whenStable();

    const element = fixture.nativeElement as HTMLElement;

    await reviewBatch(fixture, invoiceCount);

    expect(element.querySelectorAll(selector)).toHaveLength(future ? 0 : 1);

    if (future) {
      await clickReviewButton(fixture, 'Save import');

      await vi.waitFor(() => expect(approved).toHaveBeenCalledOnce());

      expect(approved.mock.calls[0][0].plan.batch.paymentsInCurrentBalance).toBeUndefined();

      return;
    }

    const checkbox = element.querySelector<HTMLInputElement>(selector)!;

    expect(checkbox.checked).toBe(false);
    expect(checkbox.labels?.[0].textContent?.trim()).toBe("These payments are already in today's balance");
    expect(element.querySelector('#import-preserve-payments-help')?.textContent?.trim()).toBe(
      'They’re saved in your history and today’s balances don’t change.',
    );
    const review = checkbox.closest('section')!.querySelector('[aria-live=polite]')!;

    expect(review.querySelectorAll('li')).toHaveLength(0);

    if (checked) {
      checkbox.click();
      fixture.detectChanges();

      expect(review.textContent).toContain('This month’s payments count toward your progress.');
      expect(review.textContent).toContain('Nive adjusts each account’s starting balance.');
      expect(review.textContent).toContain('Editing or voiding these payments later can change your balances.');
      expect(review.textContent).not.toContain('Future payments');
      expect(review.textContent).not.toContain('Other rows');
    }

    await clickReviewButton(fixture, 'Save import');

    await vi.waitFor(() => expect(approved).toHaveBeenCalledOnce());

    const { plan, accountIds, balanceDate } = approved.mock.calls[0][0];

    expect(plan.batch.paymentsInCurrentBalance).toBe(checked ? true : undefined);
    expect(balanceDate).toBe(checked ? today : undefined);

    if (!checked) {
      return;
    }

    const digest = await importReconciliationPlanDigest(plan);
    const saved = await applyImportReconciliation(ledger, plan, accountIds, digest, balanceDate);
    const balances = accountAmounts(saved, today);
    const checking = balances.get(funding)!;
    const card = balances.get(debt)!;
    const checkingBalance = formatReviewBalance(checking);
    const cardBalance = formatReviewBalance(count === 1 ? -card : card);
    const breakdown = [...review.querySelectorAll('li')].map((item) =>
      [...item.querySelectorAll('p')].map((line) => line.textContent?.trim()),
    );
    const total = count === 1 ? '1 payment · $7.25' : '2 payments · $14.50';

    expect(checking.toString()).toBe(fundingMinor);
    expect(card.toString()).toBe(debtMinor);
    expect(breakdown).toEqual([
      [
        'Synthetic checking',
        count === 1 ? `You still have ${checkingBalance}` : `Your balance stays at ${checkingBalance}`,
        total,
      ],
      ['Synthetic card', count === 1 ? `You still owe ${cardBalance}` : `Your balance stays at ${cardBalance}`, total],
    ]);
  },
);
