import { By } from '@angular/platform-browser';
import {
  addAccount,
  applyImportReconciliation,
  classifyImportReconciliation,
  emptyLedger,
  sha256,
  validateImportReconciliation,
  type Currency,
} from '@nive/finance';

import { invoiceFile, invoiceFixture, invoiceIssuer, invoiceRecipient } from './local-import.fixture';

const alternateFolio = '10000000-0000-4000-8000-000000000006';

it('reviews multiple XML files in picker order with their own names, digests and source positions', async () => {
  const f = await invoiceFixture({ ...emptyLedger(), ownerRfc: invoiceRecipient });
  const first = invoiceFile('18.00', { name: 'z-first.xml' });
  const second = invoiceFile('25.00', { name: 'a-second.xml', folio: alternateFolio });
  const [firstDigest, secondDigest] = await Promise.all(
    [first, second].map(async (file) => {
      const buffer = await file.arrayBuffer();

      return sha256(buffer);
    }),
  );

  expect(f.fixture.debugElement.query(By.css('input[type=file]')).nativeElement.multiple).toBe(true);

  f.select(first, second);

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.review()?.invoiceFiles()).toEqual([first.name, second.name]);
  });

  expect(
    f
      .review()!
      .batch()
      .groups.map(({ rows }) => rows[0].amountMinor),
  ).toEqual(['1800', '2500']);

  expect(
    f
      .review()!
      .options()
      .map(({ position, file }) => ({ position, file })),
  ).toEqual([
    { position: { group: 1, row: 1 }, file: { kind: 'file', digest: firstDigest, position: { row: 1 } } },
    { position: { group: 2, row: 1 }, file: { kind: 'file', digest: secondDigest, position: { row: 1 } } },
  ]);

  expect(f.update).not.toHaveBeenCalled();
});

it.each(['csv', 'xlsx'])('rejects a mixed XML and %s selection before reading any file', async (extension) => {
  const f = await invoiceFixture();
  const files = [invoiceFile(), new File(['date,amount'], `statement.${extension}`)];
  const reads = files.map((file) => vi.spyOn(file, 'arrayBuffer'));

  f.select(...files);

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.fixture.nativeElement.querySelector('[role=alert][tone=danger]')?.textContent).toContain(
      'You selected invoices and a bank statement at the same time. Import them separately.',
    );
  });

  expect(f.review()).toBeUndefined();
  expect(reads.every((read) => read.mock.calls.length === 0)).toBe(true);
});

it('shows exclusions with their file names in review and in the picker, and stays there if all fail', async () => {
  const f = await invoiceFixture({ ...emptyLedger(), ownerRfc: invoiceRecipient });
  const damaged = new File(['<unclosed'], 'damaged.xml');
  const other = new File(['<receipt/>'], 'receipt.xml');
  const oversized = new File([''], 'big.xml');

  vi.spyOn(oversized, 'size', 'get').mockReturnValue(5 * 1024 * 1024 + 1);
  const readOversized = vi.spyOn(oversized, 'arrayBuffer');
  const messages = [
    'damaged.xml · We couldn’t read this XML.',
    'receipt.xml · This file isn’t an invoice XML.',
    'big.xml · Over 5 MB.',
  ];
  const notices = () =>
    [...(f.fixture.nativeElement as HTMLElement).querySelectorAll('li')].map((item) =>
      item.textContent?.replaceAll(/\s+/g, ' ').trim(),
    );

  f.select(damaged, other, oversized, invoiceFile());

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.review()?.visible()).toBe(true);
    expect(notices()).toEqual(expect.arrayContaining(messages));
  });

  f.review()!.importFiles.emit();
  f.fixture.detectChanges();

  expect(f.review()?.visible()).toBe(false);
  expect(notices()).toEqual(expect.arrayContaining(messages));

  f.select(damaged, other, oversized);

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.review()).toBeUndefined();
    expect(notices()).toEqual(messages);
  });

  expect(readOversized).not.toHaveBeenCalled();
});

it('excludes a second file with the same folio even when the bytes differ', async () => {
  const f = await invoiceFixture({ ...emptyLedger(), ownerRfc: invoiceRecipient });
  const first = invoiceFile();
  const xml = await first.text();
  const copy = new File([xml, '\n'], 'copy.xml');

  f.select(first, copy, invoiceFile('90.00', { name: 'other.xml', folio: alternateFolio }));

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.review()?.invoiceFiles()).toEqual(['invoice.xml', 'other.xml']);
    expect(f.fixture.nativeElement.textContent).toContain('You already selected this invoice.');
  });
});

it('excludes conflicting copies without blocking a separate invoice', async () => {
  const f = await invoiceFixture({ ...emptyLedger(), ownerRfc: invoiceRecipient });

  f.select(
    invoiceFile(),
    invoiceFile('91.00', { name: 'conflicting.xml' }),
    invoiceFile('90.00', { name: 'other.xml', folio: alternateFolio }),
  );

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.review()?.invoiceFiles()).toEqual(['other.xml']);
    const reasons = (f.fixture.nativeElement as HTMLElement).querySelectorAll('[role=status] li');

    expect([...reasons].map((reason) => reason.textContent?.trim())).toEqual([
      'invoice.xml · Another file has this folio with different details.',
      'conflicting.xml · Another file has this folio with different details.',
    ]);
  });
});

it('excludes invoices in unsupported currencies and explains why', async () => {
  const f = await invoiceFixture({ ...emptyLedger(), ownerRfc: invoiceRecipient });

  f.select(invoiceFile('25.00', { currency: 'CAD', name: 'canadian.xml' }), invoiceFile());

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.review()?.invoiceFiles()).toEqual(['invoice.xml']);
    expect(f.fixture.nativeElement.textContent).toContain(
      'canadian.xml · This invoice uses a currency Nive doesn’t support.',
    );
  });
});

it('shows transfer and outgoing payroll explanations for each file', async () => {
  const f = await invoiceFixture({ ...emptyLedger(), ownerRfc: invoiceIssuer });
  const invoice = await invoiceFile().text();

  f.select(
    new File([invoice.replace('TipoDeComprobante="I"', 'TipoDeComprobante="T"')], 'transfer.xml'),
    new File([invoice.replace('TipoDeComprobante="I"', 'TipoDeComprobante="N"')], 'payroll.xml'),
    invoiceFile(),
  );

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.review()?.invoiceFiles()).toEqual(['invoice.xml']);
    const reasons = (f.fixture.nativeElement as HTMLElement).querySelectorAll('[role=status] li');

    expect([...reasons].map((reason) => reason.textContent?.trim())).toEqual([
      'transfer.xml · This invoice has no movement to add.',
      'payroll.xml · This invoice has no movement to add.',
    ]);
  });
});

it('keeps a saved file in the review as Already saved when selected with a new invoice', async () => {
  const accountId = crypto.randomUUID();
  const ledger = addAccount({ ...emptyLedger(), ownerRfc: invoiceRecipient }, accountId, {
    name: 'Invented checking',
    currency: 'MXN',
    openingMinor: '0',
  });
  const f = await invoiceFixture(ledger);
  const first = invoiceFile();

  f.select(first);

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.review()?.visible()).toBe(true);
  });

  const single = f.review()!;
  const batch = { ...single.batch(), groups: [{ ...single.batch().groups[0], account: { id: accountId } }] };
  const classified = await classifyImportReconciliation(ledger, batch, single.options());
  const plan = await validateImportReconciliation(ledger, {
    ...classified,
    rows: classified.rows.map((row) => ({ ...row, decision: { action: 'post' } })),
  });

  const digest = await sha256('saved invoice');
  const saved = await applyImportReconciliation(ledger, plan, [accountId], digest);

  f.ledger.set(saved);
  single.importFiles.emit();

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.fixture.debugElement.query(By.css('input[type=file]'))).not.toBeNull();
  });

  f.select(first, invoiceFile('90.00', { name: 'other.xml', folio: alternateFolio }));

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    const view = f.fixture.nativeElement as HTMLElement;

    expect(view.querySelectorAll('app-import-account.block')).toHaveLength(1);
    expect(view.querySelector('app-import-account.block')).toBe(view.querySelectorAll('app-import-account')[1]);
    expect(view.querySelector('#import-invoice-progress')).toBeNull();
  });

  const review = f.review()!;
  const replay = await classifyImportReconciliation(f.ledger(), review.batch(), review.options());

  expect(replay.rows.map(({ reason }) => reason)).toEqual(['replay', 'account_unavailable']);
});

it('asks for one RFC and rereads every selected XML after it is saved', async () => {
  const f = await invoiceFixture();
  const first = invoiceFile();
  const second = invoiceFile('90.00', { folio: alternateFolio });
  const reads = [first, second].map((file) => vi.spyOn(file, 'arrayBuffer'));

  f.select(first, second);

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.fixture.debugElement.queryAll(By.css('input[name=rfc]'))).toHaveLength(1);
    expect(f.review()?.batch().groups).toHaveLength(2);
    expect(f.review()?.visible()).toBe(false);
  });

  const update = f.update.getMockImplementation()!;
  let resume!: () => void;
  const saved = new Promise<void>((resolve) => {
    resume = resolve;
  });

  f.update.mockImplementationOnce(async (change) => {
    await update(change);

    await saved;
  });

  f.saveRfc(invoiceRecipient);

  try {
    await vi.waitFor(() => {
      expect(f.ledger().ownerRfc).toBe(invoiceRecipient);
      expect(f.fixture.componentInstance.reviewVisible()).toBe(false);
    });
  } finally {
    resume();
  }

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.review()?.visible()).toBe(true);
    expect(
      f
        .review()
        ?.batch()
        .groups.map(({ rows }) => rows[0].kind),
    ).toEqual(['expense', 'expense']);
  });

  expect(reads.every((read) => read.mock.calls.length === 2)).toBe(true);
  expect(f.update).toHaveBeenCalledOnce();
  expect(f.ledger().movements).toEqual([]);
});

it('offers each invoice only the accounts in its own currency', async () => {
  const currencies = ['MXN', 'USD'] as const;
  const ledger = currencies.reduce<ReturnType<typeof emptyLedger>>(
    (current, currency: Currency) =>
      addAccount(current, crypto.randomUUID(), {
        name: `Checking ${currency}`,
        currency,
        openingMinor: '0',
      }),
    { ...emptyLedger(), ownerRfc: invoiceRecipient },
  );
  const f = await invoiceFixture(ledger);

  const view = f.fixture.nativeElement as HTMLElement;
  const select = () => view.querySelector<HTMLSelectElement>('app-import-account.block select');
  const labels = () => [...(select()?.options ?? [])].map((option) => option.textContent?.trim());

  f.select(invoiceFile(), invoiceFile('25.00', { currency: 'USD', folio: alternateFolio }));

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(labels()).toEqual(['Select an account', 'Checking MXN (MXN)', 'Create account']);
  });

  const mxn = select()!;

  mxn.value = ledger.accounts[0].id;
  mxn.dispatchEvent(new Event('change'));

  const post = () =>
    [...view.querySelectorAll<HTMLInputElement>('app-import-account.block input[type=radio]')].find((choice) =>
      choice.labels?.[0].textContent?.includes('Add as a new expense'),
    );

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(post()).toBeDefined();
  });

  post()!.click();

  const next = () =>
    f.fixture.debugElement
      .queryAll(By.css('button'))
      .find((button) => button.nativeElement.textContent.trim() === 'Next invoice');

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(next()).toBeDefined();
  });

  next()!.triggerEventHandler('click', { isTrusted: true, preventDefault: vi.fn() });

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(labels()).toEqual(['Select an account', 'Checking USD (USD)', 'Create account']);
  });

  expect(f.update).not.toHaveBeenCalled();
});
