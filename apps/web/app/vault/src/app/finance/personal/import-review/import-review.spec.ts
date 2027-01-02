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
      .find((button) => button.nativeElement.textContent.trim() === 'Save import')!
      .triggerEventHandler('click', { isTrusted: true, preventDefault: vi.fn() });
  const rows = classified.rows.map((entry) => ({ ...entry, decision: { action: 'link' as const, targetId } }));

  vi.spyOn(child, 'review').mockImplementation(async () => {
    child.reviewed.emit({ accountId, group: batch.groups[0], rows });

    return true;
  });

  fixture.debugElement
    .queryAll(By.css('button'))
    .find((button) => button.nativeElement.textContent.trim() === 'Review all')!
    .triggerEventHandler('click', { isTrusted: true, preventDefault: vi.fn() });

  await fixture.whenStable();

  submit();

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('[role=alert]')?.textContent).toContain(
      'Match each transaction or side of a transfer only once.',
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
    fixture.detectChanges();
  };

  choose(first, 'Add movement');
  choose(second, 'Match to an existing transaction');

  fixture.debugElement
    .queryAll(By.css('button'))
    .find((button) => button.nativeElement.textContent.trim() === 'Review all')!
    .triggerEventHandler('click', { isTrusted: true, preventDefault: vi.fn() });

  await fixture.whenStable();

  const preview = (second.nativeElement as HTMLElement).querySelector('li')?.textContent;

  expect(preview).toContain('Nov 5, 2026 · Synthetic funding → Synthetic card');
  expect(preview).toContain('Matched to Synthetic payment, Nov 4, 2026');
  expect(preview).not.toContain('Choose one');

  fixture.debugElement
    .queryAll(By.css('button'))
    .find((button) => button.nativeElement.textContent.trim() === 'Save import')!
    .triggerEventHandler('click', { isTrusted: true, preventDefault: vi.fn() });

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

it('moves an already recorded invoice straight to the final review', async () => {
  const accountId = crypto.randomUUID();
  const reference = crypto.randomUUID();
  const recorded: ImportRow = {
    source: { format: 'cfdi', reference },
    cfdi: { type: 'standalone' },
    kind: 'expense',
    date: '2026-12-10',
    currency: 'MXN',
    amountMinor: '12900',
    note: 'Recorded invoice',
    category: null,
    needsReview: false,
  };
  const ledger = postMovement(
    addAccount(emptyLedger(), accountId, { name: 'Checking', currency: 'MXN', openingMinor: '0' }),
    crypto.randomUUID(),
    { kind: 'expense', date: '2026-12-10', amountMinor: '12900', note: 'Recorded invoice', accountId },
  );

  ledger.movements[0] = { ...ledger.movements[0], sources: [recorded.source] };

  const fresh = {
    ...recorded,
    note: 'New invoice',
    amountMinor: '8400',
    source: { ...recorded.source, reference: crypto.randomUUID() },
  };
  const fixture = TestBed.createComponent(ImportReview);

  fixture.componentRef.setInput('batch', {
    requestId: crypto.randomUUID(),
    groups: [{ account: { id: accountId }, rows: [recorded, fresh], budgets: [] }],
  });

  fixture.componentRef.setInput('before', ledger);
  fixture.componentRef.setInput('options', [{ position: { group: 1, row: 2 }, movementId: crypto.randomUUID() }]);

  await fixture.whenStable();

  const host = fixture.nativeElement as HTMLElement;

  expect(host.querySelector('#import-invoice-progress')).toBeNull();
  expect(host.querySelector('h2')?.hasAttribute('aria-describedby')).toBe(false);
  expect(host.textContent).not.toContain('Recorded invoice');

  const post = [...host.querySelectorAll<HTMLInputElement>('input[type=radio]')].find((radio) =>
    radio.labels?.[0].textContent?.includes('Add as a new expense'),
  );

  expect(post?.checked).toBe(false);
  post!.click();
  fixture.detectChanges();

  fixture.debugElement
    .queryAll(By.css('button'))
    .find((button) => button.nativeElement.textContent.trim() === 'Review')!
    .triggerEventHandler('click', { isTrusted: true, preventDefault: vi.fn() });

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(host.querySelector('h2')?.textContent?.trim()).toBe('Review before saving');
  });

  expect(host.textContent).toContain('Already saved');
  expect(host.textContent).toContain('New expense');
  expect(host.querySelector('#import-preserve-payments-help')).toBeNull();
  expect(host.querySelectorAll('button[aria-disabled]')).toHaveLength(0);
  expect([...host.querySelectorAll('button')].filter((button) => button.textContent?.trim() === 'Change')).toHaveLength(
    1,
  );
});
