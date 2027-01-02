import { TestBed } from '@angular/core/testing';
import { addAccount, emptyLedger, postMovement, type ImportRow } from '@nive/finance';

import { ImportAccount } from './import-account';

const text = (element: Element) => element.textContent?.replaceAll(/\s+/g, ' ').trim();
const facts = (list: Element) =>
  Object.fromEntries([...list.querySelectorAll('dt')].map((dt) => [text(dt), text(dt.nextElementSibling!)]));

it('keeps statement decisions visible and opens source and original values for the named row', async () => {
  const accountId = crypto.randomUUID();
  const cardId = crypto.randomUUID();
  const matchedId = crypto.randomUUID();
  const duplicateId = crypto.randomUUID();
  const account = { currency: 'MXN', openingMinor: '0' } as const;
  let ledger = addAccount(emptyLedger(), accountId, { ...account, name: 'Synthetic checking' });

  ledger = addAccount(ledger, cardId, { ...account, name: 'Synthetic card' });

  const expense: ImportRow = {
    source: { format: 'xlsx', sheet: 'November', row: 9 },
    kind: 'expense',
    date: '2026-11-04',
    currency: 'MXN',
    amountMinor: '1800',
    note: 'Synthetic purchase with a long name that wraps',
    category: 'Supplies',
    needsReview: false,
  };
  const matched = { ...expense, amountMinor: '2000', note: 'Statement note' };
  const duplicate = { ...expense, amountMinor: '3500', note: 'Possible second purchase' };

  for (const [id, row, note] of [
    [matchedId, matched, 'Saved purchase'],
    [duplicateId, duplicate, 'First purchase'],
  ] as const) {
    ledger = postMovement(ledger, id, {
      accountId,
      kind: 'expense',
      date: row.date!,
      amountMinor: row.amountMinor,
      note,
    });
  }

  const rows: ImportRow[] = [
    {
      ...expense,
      source: { format: 'pdf', document: 3, page: 4, row: 5, reference: 'TEST-TRANSFER' },
      kind: 'transfer',
      note: 'Card payment',
      category: null,
      transfer: { side: 'debit', counterpartyAccountId: cardId },
    },
    expense,
    { ...expense, source: { format: 'csv' }, kind: 'income', note: '', category: null },
    { ...expense, source: { format: 'csv', row: 6 }, amountMinor: '1900', note: 'Skipped purchase' },
    { ...matched, source: { format: 'csv', row: 7, reference: 'TEST-MATCH' } },
    { ...duplicate, source: { format: 'csv', row: 8 } },
  ];
  const fixture = TestBed.createComponent(ImportAccount);
  const host = fixture.nativeElement as HTMLElement;

  fixture.componentRef.setInput('group', { account: { id: accountId }, rows, budgets: [] });
  fixture.componentRef.setInput('before', ledger);
  fixture.componentRef.setInput('request', crypto.randomUUID());
  fixture.componentRef.setInput(
    'options',
    rows.map((_, index) => ({
      position: { group: 1, row: index + 1 },
      movementId: crypto.randomUUID(),
    })),
  );

  await fixture.whenStable();

  const editingRows = host.querySelectorAll('[role="group"][aria-label]');
  const category = editingRows[1].querySelector<HTMLInputElement>('input[maxlength="80"]')!;

  category.value = 'Groceries';
  category.dispatchEvent(new Event('input', { bubbles: true }));

  await fixture.whenStable();

  for (const [index, choice] of [
    [3, 'Skip'],
    [4, 'Match to an existing transaction'],
    [5, 'Add movement'],
  ] as const) {
    [...editingRows[index].querySelectorAll('fieldset label')]
      .find((label) => label.textContent?.trim().startsWith(choice))!
      .querySelector('input')!
      .click();
  }

  await expect(
    fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event),
  ).resolves.toBe(true);

  await fixture.whenStable();

  const preview = [...host.querySelectorAll('ul.workspace-list-card > li')];
  const [transfer, purchase, income, skipped, link, possibleDuplicate] = preview;

  expect(preview).toHaveLength(rows.length);
  expect(text(transfer.querySelector('.workspace-entry-context')!)).toBe(
    'Nov 4, 2026 · Synthetic checking → Synthetic card',
  );

  expect(text(transfer.querySelector('.workspace-entry-value')!)).toBe('$18');
  expect(text(purchase.querySelector('p')!)).toBe(expense.note);
  expect(text(purchase.querySelector('.workspace-entry-context')!)).toBe('Nov 4, 2026 · Expense');
  expect(purchase.querySelectorAll(':scope > p')).toHaveLength(1);
  expect(text(income)).toContain('Transaction');
  expect(text(income.querySelector('.workspace-entry-context')!)).toBe('Nov 4, 2026 · Income');
  expect(text(skipped.querySelector(':scope > p.text-sm')!)).toBe('Skipped');
  expect(text(link.querySelector(':scope > p.text-sm')!)).toBe('Matched to Saved purchase, Nov 4, 2026');
  expect(text(possibleDuplicate.querySelector(':scope > p.text-sm')!)).toBe('Possible duplicate');
  expect(host.querySelector('dd')).toBeNull();
  expect(host.textContent).not.toMatch(/New movement|Add movement/);

  const open = async (row: Element) => {
    const details = row.querySelector('details')!;

    details.open = true;
    details.dispatchEvent(new Event('toggle'));

    await fixture.whenStable();

    return [...details.querySelectorAll('dl')].map(facts);
  };

  expect(transfer.querySelector('summary')?.getAttribute('aria-label')).toBe('View details for Card payment, row 1');

  const transferFacts = await open(transfer);
  const purchaseFacts = await open(purchase);
  const linkedFacts = await open(link);

  expect(transferFacts).toEqual([
    expect.objectContaining({
      Format: 'PDF',
      Document: '3',
      Page: '4',
      Position: '5',
      'Bank reference': 'TEST-TRANSFER',
    }),
  ]);

  expect(purchaseFacts).toEqual([
    expect.objectContaining({ Format: 'XLSX', Sheet: 'November', Amount: '18.00 MXN', 'Budget category': 'Groceries' }),
    { 'Budget category': 'Supplies' },
  ]);

  expect(linkedFacts).toEqual([
    expect.objectContaining({
      'Statement date': 'Nov 4, 2026',
      'Movement date': 'Nov 4, 2026',
      'Category to add': 'Supplies',
    }),
  ]);
});
