import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import {
  addAccount,
  classifyImportReconciliation,
  emptyLedger,
  postMovement,
  type ImportBatch,
  type ImportRow,
} from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';

import { FinanceSaveNotice } from '../../finance-save-notice';
import { ImportAccount } from '../import-account/import-account';

import { ImportReview } from './import-review';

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
