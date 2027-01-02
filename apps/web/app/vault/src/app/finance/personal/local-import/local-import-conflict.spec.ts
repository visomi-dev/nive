import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { addAccount, classifyImportReconciliation, emptyLedger, validateImportReconciliation } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { ImportReview } from '../import-review/import-review';
import { LedgerStore } from '../ledger-store';

import { LocalImport } from './local-import';
import { invoiceFile, invoiceFixture, invoiceIssuer, invoiceRecipient } from './local-import.fixture';

const ready = () => true;

it('hashes the original file bytes and requires a new review when the vault revision changes', async () => {
  const ledger = signal(emptyLedger());
  const revision = signal(4);
  const update = vi.fn(async () => {
    ledger.set(emptyLedger());
    revision.set(5);

    throw new VaultError('revision-conflict');
  });

  TestBed.configureTestingModule({
    providers: [{ provide: LedgerStore, useValue: { ready, ledger, revision, update, guardReady: () => ready } }],
  });

  const fixture = TestBed.createComponent(LocalImport);
  const saved = vi.fn();

  fixture.componentInstance.applied.subscribe(saved);

  await fixture.whenStable();

  const bytes = new TextEncoder().encode(
    '\uFEFFdate,kind,amount,currency,note,reference\r\n2026-11-04,expense,24.50,MXN,Synthetic purchase,',
  );
  const file = { name: 'statement.csv', size: bytes.length, arrayBuffer: async () => bytes.buffer };

  fixture.debugElement.query(By.css('input[type=file]')).triggerEventHandler('change', {
    isTrusted: true,
    target: { files: [file], value: file.name },
  });

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.css('form:has(select)'))).not.toBeNull();
  });

  const form = fixture.debugElement.query(By.css('form:has(select)'));

  form.triggerEventHandler('submit', { isTrusted: true, preventDefault: vi.fn() });

  const review = () =>
    fixture.debugElement.query(By.directive(ImportReview))?.componentInstance as ImportReview | undefined;

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(review()).toBeDefined();
  });

  const draft = review()!;
  const [{ file: identity }] = draft.options();

  expect(identity).toEqual({
    kind: 'file',
    digest: '01304ee0113b075ab8bd8a9ee5e88b563d9ef61e5546080dbbf4b734cfd033ed',
    position: { row: 2 },
  });

  const classified = await classifyImportReconciliation(draft.before(), draft.batch(), draft.options());
  const plan = await validateImportReconciliation(draft.before(), {
    ...classified,
    rows: classified.rows.map((entry) => ({ ...entry, decision: { action: 'skip' } })),
  });

  draft.approved.emit({ plan, accountIds: ['10000000-0000-4000-8000-000000000001'] });

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('[role=alert]')?.textContent).toContain(
      'Your data changed. Review the rows again before saving.',
    );
  });

  expect(update).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), 4, undefined, undefined);
  expect(saved).not.toHaveBeenCalled();
  expect(review()?.before()).toBe(ledger());
  expect(review()?.options()[0].file).toEqual(identity);
});

it.each([
  { changeRfc: true, count: 1 },
  { changeRfc: false, count: 1 },
  { changeRfc: true, count: 2 },
  { changeRfc: false, count: 2 },
])('handles a revision conflict (changed RFC: $changeRfc, invoices: $count)', async ({ changeRfc, count }) => {
  const openingMinor = '0';
  const accountId = '10000000-0000-4000-8000-000000000001';
  const newAccountId = '10000000-0000-4000-8000-000000000002';
  const initial = addAccount({ ...emptyLedger(), ownerRfc: invoiceIssuer }, accountId, {
    name: 'Initial checking',
    currency: 'MXN',
    openingMinor,
  });
  const f = await invoiceFixture(initial);
  const files = [invoiceFile()];

  if (count === 2) {
    files.push(
      invoiceFile('90.00', { name: 'second.xml', folio: '10000000-0000-4000-8000-000000000006', currency: 'USD' }),
    );
  }

  const reads = files.map((file) => vi.spyOn(file, 'arrayBuffer'));
  const currentRfc = changeRfc ? invoiceRecipient : invoiceIssuer;
  const next = addAccount({ ...emptyLedger(), ownerRfc: currentRfc }, newAccountId, {
    name: 'Current checking',
    currency: 'MXN',
    openingMinor,
  });

  f.update.mockImplementationOnce(async () => {
    f.ledger.set(next);
    f.revision.set(5);

    throw new VaultError('revision-conflict');
  });

  f.select(...files);

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    expect(f.review()?.visible()).toBe(true);
  });

  const original = f.review()!;
  const groups = original.batch().groups;
  const options = original.options();
  const accountIds = [accountId, newAccountId].slice(0, count);
  const batch = {
    ...original.batch(),
    groups: groups.map((group, index) => ({
      ...group,
      account: index === 0 ? { id: accountId } : { name: 'Dollar account', currency: 'USD' as const, openingMinor },
    })),
  };
  const classified = await classifyImportReconciliation(initial, batch, options);
  const plan = await validateImportReconciliation(initial, {
    ...classified,
    rows: classified.rows.map((entry) => ({ ...entry, decision: { action: 'post' } })),
  });
  const view = f.fixture.nativeElement as HTMLElement;
  const alert = () => view.querySelector('[role=alert]')?.textContent;
  const progress = () => view.querySelector('#import-invoice-progress')?.textContent;
  const destination = () => view.querySelector<HTMLSelectElement>('app-import-account.block select');

  if (!changeRfc && count > 1) {
    await vi.waitFor(() => {
      f.fixture.detectChanges();
      expect([...(destination()?.options ?? [])].map(({ value }) => value)).toContain(accountId);
    });

    destination()!.value = accountId;
    destination()!.dispatchEvent(new Event('change'));

    const income = () =>
      [...view.querySelectorAll<HTMLInputElement>('app-import-account.block input[type=radio]')].find((input) =>
        input.labels?.[0].textContent?.includes('Add as new income'),
      );

    await vi.waitFor(() => {
      f.fixture.detectChanges();
      expect(income()).toBeDefined();
    });

    income()!.click();

    f.fixture.detectChanges();

    const nextInvoiceButton = f.fixture.debugElement
      .queryAll(By.css('button'))
      .find((button) => (button.nativeElement as HTMLButtonElement).textContent?.trim() === 'Next invoice');

    nextInvoiceButton?.triggerEventHandler('click', { isTrusted: true, preventDefault: vi.fn() });

    await vi.waitFor(() => {
      f.fixture.detectChanges();
      expect(progress()).toContain('Invoice 2 of 2');
    });
  }

  original.approved.emit({ plan, accountIds });

  if (changeRfc) {
    await vi.waitFor(() => {
      f.fixture.detectChanges();
      expect(alert()).toContain(count === 1 ? 'Select the XML file again' : 'Select the invoices again');
      expect(f.review()).toBeUndefined();
      expect(view.querySelector('input[name=rfc]')).toBeNull();
    });

    f.select(...files);
  }

  await vi.waitFor(() => {
    f.fixture.detectChanges();
    const review = f.review();

    expect(review?.visible()).toBe(true);
    expect(review?.before()).toBe(next);
    expect(review?.batch().groups.map(({ rows }) => rows[0].kind)).toEqual(
      files.map(() => (changeRfc ? 'expense' : 'income')),
    );

    if (!changeRfc) {
      expect(alert()).toContain('Your data changed. Review the rows again before saving.');
      expect(review?.options()).toEqual(options);
    }

    if (count <= 1) {
      return;
    }

    expect(review?.invoiceFiles()).toEqual(files.map(({ name }) => name));
    expect(progress()).toContain('Invoice 1 of 2');
    const choices = [...(destination()?.options ?? [])].map(({ value }) => value);

    expect(destination()?.value).toBe('');
    expect(choices).toContain(newAccountId);
    expect(choices).not.toContain(accountId);
  });

  for (const read of reads) {
    expect(read).toHaveBeenCalledTimes(changeRfc ? 2 : 1);
  }

  expect(f.applied).not.toHaveBeenCalled();
});

it('clears a checked balance option and reviews the refreshed amounts after a revision conflict', async () => {
  const funding = crypto.randomUUID();
  const debt = crypto.randomUUID();
  const initial = addAccount(
    addAccount(emptyLedger(), funding, { name: 'Synthetic checking', currency: 'MXN', openingMinor: '420000' }),
    debt,
    {
      name: 'Synthetic card',
      currency: 'MXN',
      openingMinor: '-185000',
      profile: {
        kind: 'debt',
        subtype: 'credit_card',
        annualRateBps: 0,
        paymentDay: 15,
        statementCutDay: 20,
        minimumPaymentMinor: '100',
      },
    },
  );
  const f = await invoiceFixture(initial);
  const latest = {
    ...initial,
    accounts: initial.accounts.map((account) =>
      account.id === debt ? { ...account, openingMinor: '-210000' } : account,
    ),
  };

  f.update.mockImplementationOnce(async () => {
    f.ledger.set(latest);
    f.revision.set(5);

    throw new VaultError('revision-conflict');
  });

  const text = 'date,kind,amount,currency,note,reference\n2020-03-18,expense,72.50,MXN,Synthetic payment,';
  const bytes = new TextEncoder().encode(text);
  const file = new File([text], 'statement.csv');

  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer });
  f.select(file);
  const { fixture } = f;
  const element = fixture.nativeElement as HTMLElement;
  const check = () => element.querySelector<HTMLInputElement>('input[aria-describedby=import-preserve-payments-help]');

  const mapForm = await vi.waitFor(() => {
    fixture.detectChanges();
    const form = fixture.debugElement.query(By.css('form:has(select)'));

    expect(form).not.toBeNull();

    return form;
  });

  mapForm.triggerEventHandler('submit', { isTrusted: true, preventDefault: vi.fn() });

  const select = async (selector: string, value: string) => {
    const control = await vi.waitFor(() => {
      fixture.detectChanges();
      const input = element.querySelector<HTMLSelectElement>(selector);

      expect(Array.from(input?.options ?? [], (option) => option.value)).toContain(value);

      return input!;
    });

    control.value = value;
    control.dispatchEvent(new Event('change'));

    await fixture.whenStable();
  };

  const click = async (name: string) => {
    const button = await vi.waitFor(() => {
      fixture.detectChanges();
      const found = fixture.debugElement
        .queryAll(By.css('app-import-review button'))
        .find(({ nativeElement }) => (nativeElement as HTMLButtonElement).textContent?.trim() === name);

      expect((found?.nativeElement as HTMLButtonElement | undefined)?.disabled).toBe(false);

      return found!;
    });

    button.triggerEventHandler('click', { isTrusted: true, preventDefault: vi.fn() });

    await fixture.whenStable();
  };

  const reviewPayment = async () => {
    await select('app-import-account select', funding);

    const details = [...element.querySelectorAll<HTMLElement>('app-import-account summary')].find(
      (summary) => summary.textContent?.trim() === 'Change details',
    );

    details?.click();

    await select('app-import-account select:has(option[value=transfer])', 'transfer');

    await select('app-import-account select:has(option[value=debit])', 'debit');

    await select('app-import-account select[id$="-counterparty"]', debt);

    await click('Review all');

    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(check()?.checked).toBe(false);
    });

    check()!.click();
    fixture.detectChanges();
  };

  await reviewPayment();

  expect(element.textContent).toContain('1,850.00');

  await click('Save import');

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(f.review()?.before()).toBe(latest);
    expect(element.textContent).toContain('Your data changed. Review the rows again before saving.');
    expect(check()).toBeNull();
  });

  expect(f.applied).not.toHaveBeenCalled();

  await reviewPayment();

  expect(element.textContent).toContain('2,100.00');
  expect(element.textContent).not.toContain('1,850.00');
});
