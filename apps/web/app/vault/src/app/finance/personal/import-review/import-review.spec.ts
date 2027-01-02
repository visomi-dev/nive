import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import {
  accountAmounts,
  addAccount,
  applyImportReconciliation,
  classifyImportReconciliation,
  emptyLedger,
  importReconciliationPlanDigest,
  postMovement,
  type ImportBatch,
  type ImportRow,
} from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';

import { FinanceSaveNotice } from '../../finance-save-notice';
import { ImportAccount } from '../import-account/import-account';
import { LedgerDay } from '../ledger-day';
import { formatLedgerMoney } from '../ledger-view';

import { ImportReview, type ApprovedImport } from './import-review';

function formatReviewBalance(minor: bigint): string {
  return formatLedgerMoney(minor.toString(), 'MXN', 'en', 'own').replace('-', '−');
}

it.each(['open', 'closed'])('validates batch approval when the editor is %s', async (view) => {
  TestBed.configureTestingModule({
    providers: [FinanceSaveNotice, { provide: Session, useValue: { operationVersion: signal(0) } }],
  });

  const notice = TestBed.inject(FinanceSaveNotice);
  const accountId = '10000000-0000-4000-8000-000000000001';
  const targetId = '10000000-0000-4000-8000-000000000002';
  const account = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic checking',
    currency: 'MXN',
    openingMinor: '0',
  });
  const ledger = postMovement(account, targetId, {
    accountId,
    kind: 'expense',
    date: '2026-11-04',
    amountMinor: '2450',
    note: 'Synthetic target',
  });
  const row: ImportRow = {
    source: { format: 'csv' },
    kind: 'expense',
    date: '2026-11-04',
    currency: 'MXN',
    amountMinor: '2450',
    note: 'Synthetic evidence',
    category: 'Supplies',
    needsReview: false,
  };
  const batch: ImportBatch = {
    requestId: crypto.randomUUID(),
    groups: [{ account: { id: accountId }, rows: [row, row], budgets: [] }],
  };
  const classified = await classifyImportReconciliation(ledger, batch);
  const fixture = TestBed.createComponent(ImportReview);
  const approved = vi.fn();

  fixture.componentRef.setInput('batch', batch);
  fixture.componentRef.setInput('before', ledger);
  fixture.componentRef.setInput('options', []);
  fixture.componentInstance.approved.subscribe(approved);

  await fixture.whenStable();

  const child = fixture.debugElement.query(By.directive(ImportAccount)).componentInstance as ImportAccount;
  const submit = () =>
    fixture.debugElement
      .queryAll(By.css('button'))
      .find((button) => button.nativeElement.textContent.trim() === 'Approve and save import')!
      .triggerEventHandler('click', { isTrusted: true });
  const rows = classified.rows.map((entry) => ({ ...entry, decision: { action: 'link' as const, targetId } }));

  child.reviewed.emit({ accountId, group: batch.groups[0], rows });
  submit();

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('[role=alert]')?.textContent).toContain(
      'Check the row choices across the batch',
    );
  });

  expect(approved).not.toHaveBeenCalled();

  child.reviewed.emit({
    accountId,
    group: batch.groups[0],
    rows: [rows[0], { ...rows[1], decision: { action: 'skip' } }],
  });

  submit();

  if (view === 'closed') {
    fixture.destroy();

    await vi.waitFor(() => expect(notice.message()).toBe('Your change wasn’t saved. Try again in Personal.'));

    expect(approved).not.toHaveBeenCalled();

    return;
  }

  await vi.waitFor(() => expect(approved).toHaveBeenCalledOnce());

  expect(approved).toHaveBeenCalledWith(expect.objectContaining({ accountIds: [accountId] }));
  expect(notice.message()).toBe('');
});

it('shows a planned transfer in the opposite statement group and validates both choices together', async () => {
  const fundingId = crypto.randomUUID();
  const cardId = crypto.randomUUID();
  const targetId = crypto.randomUUID();
  const account = { name: 'Synthetic funding', currency: 'MXN' as const, openingMinor: '0' };
  const ledger = addAccount(addAccount(emptyLedger(), fundingId, account), cardId, {
    ...account,
    name: 'Synthetic card',
  });
  const debit: ImportRow = {
    source: { format: 'csv' },
    kind: 'transfer',
    date: '2026-11-04',
    currency: 'MXN',
    amountMinor: '2450',
    note: 'Synthetic payment',
    category: null,
    needsReview: false,
    transfer: { side: 'debit', counterpartyAccountId: cardId },
  };
  const credit: ImportRow = {
    ...debit,
    date: '2026-11-05',
    transfer: { side: 'credit', counterpartyAccountId: fundingId },
  };
  const batch: ImportBatch = {
    requestId: crypto.randomUUID(),
    groups: [
      { account: { id: fundingId }, rows: [debit], budgets: [] },
      { account: { id: cardId }, rows: [credit], budgets: [] },
    ],
  };
  const fixture = TestBed.createComponent(ImportReview);
  const approved = vi.fn();

  fixture.componentRef.setInput('batch', batch);
  fixture.componentRef.setInput('before', ledger);
  fixture.componentRef.setInput('options', [
    { position: { group: 1, row: 1 }, movementId: targetId },
    { position: { group: 2, row: 1 }, movementId: crypto.randomUUID() },
  ]);

  fixture.componentInstance.approved.subscribe(approved);

  await fixture.whenStable();

  const [first, second] = fixture.debugElement.queryAll(By.directive(ImportAccount));
  const choose = (group: typeof first, text: string) => {
    const host = group.nativeElement as HTMLElement;
    const button = [...host.querySelectorAll<HTMLInputElement>('input[type=radio]')].find((input) =>
      input.labels?.[0].textContent?.includes(text),
    );

    expect(button?.checked).toBe(false);
    button!.click();
    group.query(By.css('form')).triggerEventHandler('submit', { isTrusted: true, preventDefault: vi.fn() });
  };

  choose(first, 'Add movement');
  choose(second, 'Link to transaction');

  await fixture.whenStable();

  expect((second.nativeElement as HTMLElement).querySelector('li')?.textContent).toContain(
    'Nov 4, 2026 · Synthetic payment · Synthetic funding → Synthetic card',
  );

  fixture.debugElement
    .queryAll(By.css('button'))
    .find((button) => button.nativeElement.textContent.trim() === 'Approve and save import')!
    .triggerEventHandler('click', { isTrusted: true });

  await vi.waitFor(() => expect(approved).toHaveBeenCalledOnce());

  expect(approved).toHaveBeenCalledWith(
    expect.objectContaining({
      plan: expect.objectContaining({
        rows: [
          expect.objectContaining({ decision: { action: 'post' } }),
          expect.objectContaining({ decision: { action: 'link', targetId } }),
        ],
      }),
    }),
  );
});

it.each([
  { checked: false, fundingMinor: '10000', debtMinor: '-20000', count: 1 },
  { checked: true, fundingMinor: '10000', debtMinor: '-20000', count: 1 },
  { checked: true, fundingMinor: '-5000', debtMinor: '2500', count: 2 },
])(
  'reviews and saves debt payments (checked $checked, funding $fundingMinor, debt $debtMinor)',
  async ({ checked, fundingMinor, debtMinor, count }) => {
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
    const row: ImportRow = {
      source: { format: 'csv', row: 2 },
      kind: 'transfer',
      date: '2027-01-12',
      currency: 'MXN',
      amountMinor: '725',
      note: 'Synthetic payment',
      category: null,
      needsReview: false,
      transfer: { side: 'debit', counterpartyAccountId: debt },
    };
    const rows =
      count === 1 ? [row] : [row, { ...row, date: '2026-01-12', source: { format: 'csv' as const, row: 3 } }];
    const group = { account: { id: funding }, rows, budgets: [] };
    const batch: ImportBatch = { requestId: crypto.randomUUID(), groups: [group] };
    const options = rows.map((_, index) => ({
      position: { group: 1, row: index + 1 },
      movementId: crypto.randomUUID(),
    }));
    const classified = await classifyImportReconciliation(ledger, batch, options);
    const fixture = TestBed.createComponent(ImportReview);
    const approved = vi.fn<(approval: ApprovedImport) => void>();

    fixture.componentRef.setInput('batch', batch);
    fixture.componentRef.setInput('before', ledger);
    fixture.componentRef.setInput('options', options);
    fixture.componentInstance.approved.subscribe(approved);

    await fixture.whenStable();

    const element = fixture.nativeElement as HTMLElement;
    const selector = '[aria-describedby=import-preserve-payments-help]';

    expect(element.querySelector(selector)).toBeNull();

    const child = fixture.debugElement.query(By.directive(ImportAccount)).componentInstance as ImportAccount;

    child.reviewed.emit({ accountId: funding, group, rows: classified.rows });
    fixture.detectChanges();

    const checkbox = element.querySelector<HTMLInputElement>(selector)!;

    expect(checkbox.type).toBe('checkbox');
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

    fixture.debugElement
      .queryAll(By.css('button'))
      .find((button) => button.nativeElement.textContent.trim() === 'Approve and save import')!
      .triggerEventHandler('click', { isTrusted: true });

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
