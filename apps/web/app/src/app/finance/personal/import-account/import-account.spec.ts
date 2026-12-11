import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import {
  addAccount,
  emptyLedger,
  postMovement,
  type ImportGroup,
  type ImportReconciliationRowOptions,
  type ImportRow,
  type Ledger,
} from '@nive/finance';

import { ImportAccount, type ReviewedImportAccount } from './import-account';

const accountId = '10000000-0000-4000-8000-000000000001';
const bankId = '10000000-0000-4000-8000-000000000002';
const requestId = '10000000-0000-4000-8000-000000000003';
const bank: ImportRow = {
  source: { format: 'csv', row: 2, reference: 'TEST-1' },
  kind: 'expense',
  date: '2026-11-04',
  currency: 'MXN',
  amountMinor: '2450',
  note: 'Synthetic purchase',
  category: 'Supplies',
  needsReview: false,
};

function setup(ledger: Ledger, rows: ImportRow[], rowOptions: ImportReconciliationRowOptions[]) {
  const fixture = TestBed.createComponent(ImportAccount);
  const group: ImportGroup = { account: { id: accountId }, rows, budgets: [] };
  const reviewed = vi.fn<(event: ReviewedImportAccount | null) => void>();

  fixture.componentRef.setInput('group', group);
  fixture.componentRef.setInput('before', ledger);
  fixture.componentRef.setInput('request', requestId);
  fixture.componentRef.setInput('options', rowOptions);
  fixture.componentInstance.reviewed.subscribe(reviewed);

  const host = fixture.nativeElement as HTMLElement;
  const labels = () => [...host.querySelectorAll('input[type=radio]')].map((input) => input.parentElement!);

  return { fixture, host, labels, reviewed };
}

const accountLedger = () =>
  addAccount(emptyLedger(), accountId, { name: 'Synthetic checking', currency: 'MXN', openingMinor: '0' });

it('offers a CFDI link to a planned bank post with its date and note, even when the invoice comes first', async () => {
  const invoice: ImportRow = { ...bank, source: { format: 'cfdi' }, date: '2026-11-01', note: 'Synthetic invoice' };
  const { fixture, labels, reviewed } = setup(
    accountLedger(),
    [invoice, bank],
    [{ position: { group: 1, row: 2 }, movementId: bankId }],
  );

  await fixture.whenStable();

  const link = labels().find((label) => label.textContent?.includes('Link evidence'));

  expect(link?.textContent).toContain('2026-11-04 · Synthetic purchase');
  expect(link?.querySelector('input')?.checked).toBe(false);
  link!.querySelector('input')!.click();

  fixture.debugElement
    .query(By.css('form'))
    .triggerEventHandler('submit', { isTrusted: true, preventDefault: vi.fn() });

  await fixture.whenStable();

  expect(reviewed).toHaveBeenCalledWith(
    expect.objectContaining({
      rows: [
        expect.objectContaining({ decision: { action: 'link', targetId: bankId } }),
        expect.objectContaining({ decision: { action: 'post' } }),
      ],
    }),
  );
});

it('offers only explicit post or skip for a voided reference and locks a saved skip from the same file', async () => {
  const ledger = postMovement(accountLedger(), bankId, {
    accountId,
    kind: 'expense',
    date: bank.date!,
    amountMinor: bank.amountMinor!,
    note: bank.note,
  });

  ledger.movements[0] = { ...ledger.movements[0], voided: true, sources: [bank.source] };
  const file = { kind: 'file', digest: 'a'.repeat(64), position: { row: 3 } } as const;

  ledger.imports.push({ id: requestId, digest: file.digest, rowOutcomes: [{ sourceIdentity: file, outcome: 'skip' }] });
  const { fixture, host, labels } = setup(
    ledger,
    [bank, { ...bank, source: { format: 'csv', row: 3 } }],
    [{ position: { group: 1, row: 2 }, file }],
  );

  await fixture.whenStable();

  expect(host.textContent).toContain('appears only on voided movements');
  expect(host.textContent).toContain('Already imported');
  expect(labels().map((label) => label.textContent?.trim())).toEqual(['Add movement', 'Skip row']);
  expect(host.querySelectorAll('input[type=radio]:checked')).toHaveLength(0);
  expect(host.querySelectorAll('input[type=date]')).toHaveLength(1);
});
