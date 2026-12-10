import { TestBed } from '@angular/core/testing';
import { addAccount, emptyLedger, postMovement, reviewGroup, type ImportRow } from '@nive/finance';

import { LedgerStore } from '../ledger-store';

import { ImportAccount } from './import-account';

it('offers same-day bank links, allows cross-date invoice links and skips only recorded references', async () => {
  const accountId = crypto.randomUUID();
  const account = { id: accountId };
  const firstDate = '2026-10-01';
  const bank: ImportRow = {
    source: { format: 'csv', row: 1 },
    kind: 'expense',
    date: firstDate,
    currency: 'MXN',
    amountMinor: '725',
    category: null,
    note: 'In-batch charge',
    needsReview: false,
  };
  const stable = { ...bank, amountMinor: '2000', source: { ...bank.source, reference: 'synthetic-known' } };
  const newRow = (row: number, reference: string, date = firstDate): ImportRow => ({
    ...bank,
    source: { format: 'csv', row, reference },
    date,
    note: 'Changed description',
  });
  const invoice: ImportRow = {
    ...bank,
    source: { format: 'cfdi', reference: crypto.randomUUID() },
    date: '2026-09-30',
  };
  const base = postMovement(
    addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }),
    crypto.randomUUID(),
    { accountId, kind: 'expense', amountMinor: '725', date: firstDate, note: 'Edited saved note' },
  );
  const ledger = reviewGroup(
    base,
    { account, rows: [stable], budgets: [] },
    {
      accountId,
      account: null,
      rows: [{ id: crypto.randomUUID(), row: stable, decision: { action: 'post' } }],
      budgets: [],
    },
  );

  TestBed.configureTestingModule({ providers: [{ provide: LedgerStore, useValue: { ledger: () => ledger } }] });
  const fixture = TestBed.createComponent(ImportAccount);
  const host = fixture.nativeElement as HTMLElement;
  const rows = [
    bank,
    newRow(2, 'synthetic-1'),
    newRow(3, 'synthetic-2'),
    newRow(4, 'synthetic-later', '2026-10-02'),
    invoice,
    { ...stable, note: 'Different note for the same reference' },
  ];

  fixture.componentRef.setInput('group', { account, rows, budgets: [] });

  await fixture.whenStable();

  const decisions = [...host.querySelectorAll<HTMLSelectElement>('fieldset select[required]')];
  const links = (index: number) =>
    [...decisions[index].options].filter(({ text }) => text.includes('Link evidence')).map(({ text }) => text);
  const choose = (index: number, value: string) => {
    decisions[index].value = value;
    decisions[index].dispatchEvent(new Event('change', { bubbles: true }));
  };

  expect(decisions).toHaveLength(5);
  expect(host.querySelector('fieldset:last-of-type')?.textContent).toContain('Skip row');
  expect(decisions[1].value).toBe('');
  expect(decisions[2].value).toBe('');
  expect(links(1)).toEqual([expect.stringContaining('Edited saved note')]);
  expect(links(2)).toEqual(links(1));

  choose(0, 'post');

  await fixture.whenStable();

  expect(links(1)).toEqual([expect.stringContaining('Edited saved note'), expect.stringContaining('In-batch charge')]);
  expect(links(3)).toEqual([]);
  expect(links(4)).toEqual(links(1));

  const saved = [...decisions[1].options].find(({ text }) => text.includes('Edited saved note'))!;

  choose(1, saved.value);

  await fixture.whenStable();

  expect(links(2)).toEqual([expect.stringContaining('In-batch charge')]);
});
