import { TestBed } from '@angular/core/testing';
import {
  addAccount,
  applyImportReconciliation,
  archiveAccount,
  classifyImportReconciliation,
  emptyLedger,
  importDigest,
  maxLedgerMovements,
  postMovement,
  validateImportReconciliation,
  type ImportGroup,
  type ImportReconciliationRowOptions,
  type ImportRow,
  type Ledger,
} from '@nive/finance';

import { ImportAccount, type ReviewedImportAccount } from './import-account';

const accountId = '10000000-0000-4000-8000-000000000001';
const bankId = '10000000-0000-4000-8000-000000000002';
const requestId = '10000000-0000-4000-8000-000000000003';
const cardId = '10000000-0000-4000-8000-000000000004';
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
  const invoice = rows.findIndex(({ source }) => source.format === 'cfdi');

  fixture.componentRef.setInput('invoice-row', invoice < 0 ? null : invoice);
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

const card = { name: 'Synthetic card', currency: 'MXN' as const, openingMinor: '0' };
const debit: ImportRow = {
  ...bank,
  kind: 'transfer',
  category: null,
  transfer: { side: 'debit', counterpartyAccountId: cardId },
};

it('reviews a deferred USD invoice for a new USD account', async () => {
  const account = { name: 'Synthetic MXN account', currency: 'MXN', openingMinor: '1500' } as const;
  const usdAccount = { name: 'Synthetic USD account', currency: 'USD', openingMinor: '0' } as const;
  const invoice: ImportRow = {
    ...bank,
    currency: 'USD',
    source: { format: 'cfdi', row: 1, reference: crypto.randomUUID() },
    cfdi: { type: 'pending' },
  };
  const options: ImportReconciliationRowOptions[] = [
    {
      position: { group: 1, row: 1 },
      file: { kind: 'file', digest: 'a'.repeat(64), position: { row: 1 } },
    },
  ];
  const ledger = emptyLedger();
  const original = await classifyImportReconciliation(
    ledger,
    { requestId, groups: [{ account, rows: [bank, invoice], budgets: [] }] },
    [
      { position: { group: 1, row: 1 }, movementId: bankId },
      { ...options[0], position: { group: 1, row: 2 } },
    ],
  );

  expect(original.rows[1].reason).toBe('currency_mismatch');

  const approved = await validateImportReconciliation(ledger, {
    ...original,
    rows: [original.rows[0], { ...original.rows[1], decision: { action: 'skip' } }],
  });
  const saved = await applyImportReconciliation(ledger, approved, [accountId]);
  const { fixture, host, labels, reviewed } = setup(saved, [invoice], options);

  fixture.componentRef.setInput('group', { account: usdAccount, rows: [invoice], budgets: [] });

  await fixture.whenStable();

  expect(host.querySelector('[role="alert"]')).toBeNull();

  labels()
    .find((label) => label.textContent?.includes('Save pending invoice'))!
    .querySelector('input')!
    .click();

  await fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await vi.waitFor(() =>
    expect(reviewed).toHaveBeenLastCalledWith({
      accountId: expect.any(String),
      group: expect.objectContaining({ account: usdAccount }),
      rows: [expect.objectContaining({ reason: 'cfdi_pending', decision: { action: 'post' } })],
    }),
  );
});

it('reports how many new rows fit and previews the import after skipping an excess row', async () => {
  const ledger = accountLedger();

  ledger.movements = Array.from({ length: maxLedgerMovements - 1 }, () => ({
    id: crypto.randomUUID(),
    movement: { accountId, kind: 'income', date: '2026-01-01', amountMinor: '100', note: 'Synthetic' },
    voided: true,
  }));

  const { fixture, host, labels, reviewed } = setup(
    ledger,
    [bank, { ...bank, source: { format: 'csv', row: 3, reference: 'TEST-2' } }],
    [1, 2].map((row) => ({ position: { group: 1, row }, movementId: crypto.randomUUID() })),
  );
  const review = () =>
    fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await fixture.whenStable();

  await review();

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('You can add up to 1 of these transactions.');
  });

  expect(reviewed).not.toHaveBeenCalled();

  labels()
    .find((label) => label.textContent?.includes('Skip'))!
    .querySelector('input')!
    .click();

  await review();

  await vi.waitFor(() => expect(reviewed).toHaveBeenCalledOnce());

  await fixture.whenStable();

  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('keeps the currency code for a skipped transaction in a different currency', async () => {
  const usd: ImportRow = { ...bank, currency: 'USD', source: { format: 'csv', row: 3 } };
  const { fixture, host, labels } = setup(
    accountLedger(),
    [bank, usd],
    [{ position: { group: 1, row: 1 }, movementId: bankId }],
  );

  await fixture.whenStable();

  labels()
    .filter((label) => label.textContent?.trim() === 'Skip')
    .at(-1)!
    .querySelector('input')!
    .click();

  await fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await fixture.whenStable();

  const amounts = [...host.querySelectorAll('li .workspace-entry-value')].map((amount) => amount.textContent?.trim());

  expect(amounts).toEqual(['$24.50', 'USD\u00a024.50']);
});

it('disambiguates same-name counterparties in the picker and in the reviewed transfer', async () => {
  const otherId = '10000000-0000-4000-8000-000000000005';
  const ledger = addAccount(addAccount(accountLedger(), cardId, card), otherId, card);
  const { fixture, host, reviewed } = setup(ledger, [debit], [{ position: { group: 1, row: 1 }, movementId: bankId }]);

  await fixture.whenStable();

  const picker = host.querySelector<HTMLSelectElement>('select[id$="-counterparty"]');

  expect([...picker!.options].slice(1).map(({ text }) => text)).toEqual([
    'Synthetic card (000004) (MXN)',
    'Synthetic card (000005) (MXN)',
  ]);

  await fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await vi.waitFor(() => expect(reviewed).toHaveBeenCalledOnce());

  await fixture.whenStable();

  const preview = host.querySelector('li')?.textContent;

  expect(preview).toContain('Synthetic checking → Synthetic card (000004)');
  expect(preview).not.toContain(cardId);
});

it('labels the statement and movement dates when previewing a link to an archived counterparty', async () => {
  const ledger = archiveAccount(
    postMovement(addAccount(accountLedger(), cardId, card), bankId, {
      kind: 'transfer',
      accountId,
      destinationId: cardId,
      date: '2026-11-02',
      amountMinor: debit.amountMinor!,
      note: 'Synthetic card payment',
    }),
    cardId,
  );
  const { fixture, labels, host, reviewed } = setup(ledger, [debit], []);

  await fixture.whenStable();

  expect(host.querySelector<HTMLSelectElement>('select[id$="-counterparty"]')?.selectedOptions[0].text).toContain(
    'Archived',
  );

  expect(labels().map((label) => label.textContent?.trim())).not.toContain('Add movement');
  labels()
    .find((label) => label.textContent?.includes('Match to an existing transaction'))!
    .querySelector('input')!
    .click();

  await fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await vi.waitFor(() => expect(reviewed).toHaveBeenCalledOnce());

  await fixture.whenStable();

  const preview = host.querySelector('li')?.textContent?.replaceAll(/\s+/g, ' ');

  expect(preview).toContain('Nov 4, 2026 · Synthetic checking → Synthetic card');
  expect(preview).toContain('Matched to Synthetic card payment, Nov 2, 2026');
});

it('offers a CFDI link to a planned bank post with its date and note, even when the invoice comes first', async () => {
  const invoice: ImportRow = {
    ...bank,
    source: { format: 'cfdi' },
    cfdi: { type: 'standalone' },
    date: '2026-11-01',
    note: 'Synthetic invoice',
  };
  const { fixture, labels, reviewed } = setup(
    accountLedger(),
    [invoice, bank],
    [{ position: { group: 1, row: 2 }, movementId: bankId }],
  );

  await fixture.whenStable();

  const link = labels().find((label) => label.textContent?.includes('Match to an existing expense'));

  expect(link?.textContent).toContain('Synthetic purchase · Nov 4, 2026');
  expect(link?.querySelector('input')?.checked).toBe(false);
  link!.querySelector('input')!.click();

  await fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await vi.waitFor(() =>
    expect(reviewed).toHaveBeenCalledWith(
      expect.objectContaining({
        rows: [
          expect.objectContaining({ decision: { action: 'link', targetId: bankId } }),
          expect.objectContaining({ decision: { action: 'post' } }),
        ],
      }),
    ),
  );
});

it.each([false, true])('shows the expense settlement with link confirmation = %s', async (confirmLink) => {
  const invoice = crypto.randomUUID();
  const payment: ImportRow = {
    ...bank,
    source: { format: 'cfdi', reference: crypto.randomUUID(), row: 1 },
    kind: null,
    date: '2026-11-05',
    cfdi: {
      type: 'payment',
      counterparty: { rfc: 'QQQ010101Q90', name: 'Synthetic vendor' },
      allocations: [{ invoice, currency: 'MXN', amountMinor: bank.amountMinor }],
    },
  };
  const pending: ImportRow = {
    ...bank,
    source: { format: 'cfdi', reference: invoice, row: 1 },
    cfdi: { type: 'pending' },
  };
  const ledger = postMovement(accountLedger(), bankId, {
    accountId,
    kind: 'expense',
    date: '2026-11-05',
    amountMinor: '2550',
    note: 'Synthetic vendor',
  });
  const { fixture, host, labels, reviewed } = setup(ledger, [payment, pending], []);

  await fixture.whenStable();

  const radio = (label: string) =>
    labels()
      .find((item) => item.textContent?.includes(label))!
      .querySelector('input')!;
  const link = radio('Match to an existing transaction');

  expect(link.labels?.[0].textContent).toContain('$25.50');
  expect(link.checked).toBe(false);
  expect(radio('Save the payment on its own').checked).toBe(false);
  expect(host.textContent).not.toContain('Add invoice payment as a transaction');

  (confirmLink ? link : radio('Save the payment on its own')).click();

  fixture.componentRef.setInput('invoice-row', 1);

  await fixture.whenStable();

  radio('Save pending invoice').click();

  await fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await vi.waitFor(() => expect(reviewed).toHaveBeenCalledOnce());

  await fixture.whenStable();

  expect(host.querySelector('li')?.textContent).toContain('Expense');
  expect(host.querySelector('li')?.textContent).not.toContain('Income');
  expect(reviewed.mock.calls[0][0]?.rows[0].decision).toEqual(
    confirmLink ? { action: 'link', targetId: bankId } : { action: 'settle' },
  );
});

it('names link radios with their bank and CFDI references and shows the selected reference in details', async () => {
  const otherId = crypto.randomUUID();
  const movement = {
    accountId,
    kind: 'expense' as const,
    date: bank.date!,
    amountMinor: bank.amountMinor!,
    note: bank.note,
  };
  const ledger = postMovement(postMovement(accountLedger(), bankId, movement), otherId, movement);

  ledger.movements[0].sources = [bank.source, { format: 'cfdi', reference: 'SYNTHETIC-CFDI' }];
  ledger.movements[1].sources = [{ ...bank.source, reference: 'TEST-2' }];
  const { fixture, host } = setup(ledger, [{ ...bank, source: { format: 'csv' } }], []);

  await fixture.whenStable();

  const radios = [...host.querySelectorAll<HTMLInputElement>('input[type=radio]')].slice(-2);
  const name = (radio: HTMLInputElement) =>
    [...radio.labels![0].querySelectorAll('span.block')].map((span) => span.textContent?.trim()).join(' ');

  expect(radios.map(name)).toEqual([
    'Match to an existing transaction Nov 4, 2026 · Synthetic purchase · Bank reference TEST-1 · CFDI UUID SYNTHETIC-CFDI',
    'Match to an existing transaction Nov 4, 2026 · Synthetic purchase · Bank reference TEST-2',
  ]);

  radios[1].click();

  await fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await fixture.whenStable();

  const details = host.querySelector<HTMLDetailsElement>('li details')!;

  details.open = true;
  details.dispatchEvent(new Event('toggle'));

  await fixture.whenStable();

  expect([...details.querySelectorAll('dd')].map(({ textContent }) => textContent)).toContain('TEST-2');
});

it('prefills Add movement for complete CSV values with an empty category', async () => {
  const { fixture, reviewed, host } = setup(
    accountLedger(),
    [{ ...bank, category: null }],
    [{ position: { group: 1, row: 1 }, movementId: bankId }],
  );

  await fixture.whenStable();

  expect(host.querySelector('input:checked')?.parentElement?.textContent?.trim()).toBe('Add movement');

  await fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await vi.waitFor(() =>
    expect(reviewed).toHaveBeenCalledWith(
      expect.objectContaining({
        group: expect.objectContaining({ rows: [expect.objectContaining({ category: null })] }),
        rows: [expect.objectContaining({ decision: { action: 'post' } })],
      }),
    ),
  );
});

it.each([bank, debit])('announces which $kind rows share a reference without exposing dates', async (row) => {
  const other = { ...row, date: '2026-11-06', source: { ...row.source, row: 5, reference: 'test-1' } };
  const { fixture, host, labels, reviewed } = setup(
    addAccount(accountLedger(), cardId, card),
    [row, other],
    [
      { position: { group: 1, row: 1 }, movementId: bankId },
      { position: { group: 1, row: 2 }, movementId: crypto.randomUUID() },
    ],
  );
  const submit = () =>
    fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await fixture.whenStable();

  for (const label of labels().filter((item) => item.textContent?.trim() === 'Add movement')) {
    label.querySelector('input')!.click();
  }

  await submit();

  await vi.waitFor(() => {
    fixture.detectChanges();
    const diagnostic = host.querySelector('[role=alert]')?.textContent;

    expect(diagnostic).toContain('Transactions at positions 2 and 5 share a reference. Skip one and review again.');

    expect(diagnostic).not.toMatch(/2026-11-(04|06)/);
  });

  expect(reviewed).not.toHaveBeenCalled();

  labels().at(-1)!.querySelector('input')!.click();

  await submit();

  await vi.waitFor(() => expect(reviewed).toHaveBeenCalledOnce());

  fixture.detectChanges();
  expect(host.querySelector('[role=alert]')).toBeNull();
});

it('requires explicit settlement confirmation for a CFDI reference found on a voided movement', async () => {
  const ledger = postMovement(accountLedger(), bankId, {
    accountId,
    kind: 'expense',
    date: bank.date!,
    amountMinor: bank.amountMinor!,
    note: bank.note,
  });
  const invoice: ImportRow = {
    ...bank,
    source: { format: 'cfdi', reference: 'SYNTHETIC-CFDI' },
    cfdi: { type: 'standalone' },
  };

  ledger.movements[0] = { ...ledger.movements[0], voided: true, sources: [invoice.source] };
  const { fixture, labels, reviewed, host } = setup(
    ledger,
    [invoice],
    [{ position: { group: 1, row: 1 }, movementId: crypto.randomUUID() }],
  );

  await fixture.whenStable();

  expect(host.textContent).toContain('This invoice reference appears only on voided movements');
  expect(host.querySelector('input:checked')).toBeNull();
  expect(labels().map((label) => label.textContent?.trim())).toEqual([
    'Add as a new expenseSaved with the date Nov 4, 2026',
    'SkipNothing from this invoice is saved',
  ]);

  labels()[0].querySelector('input')!.click();

  await fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await vi.waitFor(() =>
    expect(reviewed).toHaveBeenCalledWith(
      expect.objectContaining({
        rows: [expect.objectContaining({ decision: { action: 'post' } })],
      }),
    ),
  );
});

it('shows the amount to settle out of the full payment before and after reviewing the account', async () => {
  const legacyInvoice = crypto.randomUUID();
  const pendingInvoice = crypto.randomUUID();
  const ledger = postMovement(accountLedger(), bankId, {
    accountId,
    kind: 'expense',
    date: '2026-11-04',
    amountMinor: '1200',
    note: 'Synthetic legacy invoice',
  });

  ledger.movements[0].sources = [{ format: 'cfdi', reference: legacyInvoice }];
  ledger.pendingCfdi = [
    {
      uuid: pendingInvoice,
      accountId,
      kind: 'expense',
      date: '2026-11-04',
      currency: 'MXN',
      amountMinor: '1250',
      note: 'Synthetic pending invoice',
      category: null,
      source: { format: 'cfdi', reference: pendingInvoice },
      payments: [],
    },
  ];
  const payment: ImportRow = {
    ...bank,
    kind: null,
    date: '2026-11-05',
    source: { format: 'cfdi', row: 1, reference: crypto.randomUUID() },
    cfdi: {
      type: 'payment',
      allocations: [
        { invoice: legacyInvoice, currency: 'MXN', amountMinor: '1200' },
        { invoice: pendingInvoice, currency: 'MXN', amountMinor: '1250' },
      ],
    },
  };
  const { fixture, host, reviewed } = setup(ledger, [payment], []);
  const amount = 'Settle $12.50 of $24.50';

  await fixture.whenStable();

  expect(host.textContent).toContain(amount);

  [...host.querySelectorAll('label')]
    .find((label) => label.textContent?.includes('Save the payment on its own'))!
    .querySelector('input')!
    .click();

  await fixture.componentInstance.review({ isTrusted: true, preventDefault: vi.fn() } as unknown as Event);

  await vi.waitFor(() => expect(reviewed).toHaveBeenCalledOnce());

  await fixture.whenStable();

  expect(host.querySelector('li .workspace-entry-value')?.textContent?.trim()).toBe(amount);
});

it('locks a saved file outcome when the same batch arrives without file metadata', async () => {
  const ledger = accountLedger();
  const group = { account: { id: accountId }, rows: [bank], budgets: [] };
  const digest = await importDigest({ requestId, groups: [group] });

  ledger.imports.push({
    id: crypto.randomUUID(),
    digest,
    rowOutcomes: [{ sourceIdentity: { kind: 'file', digest: 'a'.repeat(64), position: { row: 2 } }, outcome: 'skip' }],
  });

  const { fixture, host, labels } = setup(ledger, [bank], []);

  await fixture.whenStable();

  expect(host.textContent).toContain('Already imported');
  expect(labels()).toEqual([]);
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
  expect(labels().map((label) => label.textContent?.trim())).toEqual(['Add movement', 'Skip']);
  expect(host.querySelectorAll('input[type=radio]:checked')).toHaveLength(0);
  expect(host.querySelectorAll('input[type=date]')).toHaveLength(1);
});

it('formats invoice item remainders in the currencies shown in the import review', async () => {
  const ledger = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic USD account',
    currency: 'USD',
    openingMinor: '0',
  });
  const usd: ImportRow = {
    ...bank,
    currency: 'USD',
    amountMinor: '153600',
    items: [{ name: 'Synthetic supplies', quantity: '1', amountMinor: '3600' }],
  };
  const mxn: ImportRow = { ...usd, currency: 'MXN', source: { format: 'csv', row: 3 } };
  const { fixture, host } = setup(ledger, [usd], []);

  await fixture.whenStable();

  expect(host.textContent).toContain('Not itemized · $1,500');

  fixture.componentRef.setInput('group', { account: { id: accountId }, rows: [usd, mxn], budgets: [] });

  await fixture.whenStable();

  expect(host.textContent).toContain('Not itemized · $1,500');
  expect(host.textContent).toContain('Not itemized · MX$1,500');
});
