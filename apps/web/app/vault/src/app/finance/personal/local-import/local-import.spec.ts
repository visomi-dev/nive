import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { classifyImportReconciliation, emptyLedger, validateImportReconciliation } from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';
import { VaultError } from '@visomi-stack/shared-db';

import { FinanceSaveNotice } from '../../finance-save-notice';
import { ImportReview } from '../import-review/import-review';
import { LedgerStore } from '../ledger-store';

import { LocalImport } from './local-import';

const ready = () => true;

it('keeps the expanded state in sync when the summary is toggled', async () => {
  TestBed.configureTestingModule({ providers: [{ provide: LedgerStore, useValue: { ready: () => false } }] });

  const fixture = TestBed.createComponent(LocalImport);

  fixture.componentRef.setInput('expanded', true);

  await fixture.whenStable();

  const details = (fixture.nativeElement as HTMLElement).querySelector('details')!;
  const summary = details.querySelector('summary')!;

  expect(details.open).toBe(true);

  summary.click();

  await vi.waitFor(() => expect(fixture.componentInstance.expanded()).toBe(false));

  await fixture.whenStable();

  expect(details.open).toBe(false);

  summary.click();

  await vi.waitFor(() => expect(fixture.componentInstance.expanded()).toBe(true));

  await fixture.whenStable();

  expect(details.open).toBe(true);

  fixture.componentRef.setInput('expanded', false);

  await fixture.whenStable();

  expect(details.open).toBe(false);
});

it('reports a missing CFDI invoice type and reviews the corrected XML with no MIME type', async () => {
  TestBed.configureTestingModule({
    providers: [
      {
        provide: LedgerStore,
        useValue: { ready, ledger: signal(emptyLedger()), revision: () => 0, guardReady: () => ready },
      },
    ],
  });

  const fixture = TestBed.createComponent(LocalImport);

  using log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  await fixture.whenStable();

  const picker = fixture.debugElement.query(By.css('input[type=file]'));
  const select = (file: File) => picker.triggerEventHandler('change', { isTrusted: true, target: { files: [file] } });
  const alert = () => fixture.debugElement.query(By.css('[role=alert]'));
  const invoice = `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="I"
    MetodoPago="PUE" Total="250.00" Moneda="MXN" Fecha="2026-12-14T12:00:00"/>`;

  select(new File([invoice.replace(' TipoDeComprobante="I"', '')], 'invoice.xml'));

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(alert()).not.toBeNull();
  });

  expect(fixture.debugElement.query(By.directive(ImportReview))).toBeNull();
  expect(log).toHaveBeenCalledExactlyOnceWith('app.local_import_failed', 'file_cfdi_invalid');

  select(new File([invoice], 'invoice.xml'));

  await vi.waitFor(() => {
    fixture.detectChanges();
    const review = fixture.debugElement.query(By.directive(ImportReview))?.componentInstance as
      ImportReview | undefined;

    expect(review?.batch().groups[0].rows[0]).toMatchObject({
      source: { format: 'cfdi', row: 1 },
      amountMinor: '25000',
      kind: null,
      needsReview: true,
    });
  });

  expect(alert()).toBeNull();
  expect(log).toHaveBeenCalledTimes(1);
});

it.each([
  [
    'payment.xml',
    `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" xmlns:p="http://www.sat.gob.mx/Pagos20"
      Version="4.0" TipoDeComprobante="P"><c:Complemento><p:Pagos Version="2.0">
        <p:Pago>${'<p:DoctoRelacionado/>'.repeat(51)}</p:Pago>
      </p:Pagos></c:Complemento></c:Comprobante>`,
    'This payment complement covers more than 50 invoice allocations.',
  ],
  [
    'statement.csv',
    `date,amount\n${'2026-12-14,-0.09\n'.repeat(2001)}`,
    'Split the file and keep the column headers in each part.',
  ],
])('gives file-specific advice for the row limit in %s', async (name, contents, message) => {
  TestBed.configureTestingModule({ providers: [{ provide: LedgerStore, useValue: { ready, ledger: emptyLedger } }] });

  const fixture = TestBed.createComponent(LocalImport);

  await fixture.whenStable();

  fixture.debugElement.query(By.css('input[type=file]')).triggerEventHandler('change', {
    isTrusted: true,
    target: { files: [new File([contents], name)] },
  });

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.css('[role=alert]'))?.nativeElement.textContent).toContain(message);
  });
});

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

  expect(update).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), 4, undefined);
  expect(saved).not.toHaveBeenCalled();
  expect(review()?.before()).toBe(ledger());
  expect(review()?.options()[0].file).toEqual(identity);
});

it('requires selecting the CFDI again after an RFC change during review', async () => {
  const issuer = 'ZZZ010101Z90';
  const recipient = 'QQQ010101Q90';
  const ledger = signal({ ...emptyLedger(), ownerRfc: issuer });
  const revision = signal(4);
  const update = vi.fn(async () => {
    ledger.set({ ...emptyLedger(), ownerRfc: recipient });
    revision.set(5);

    throw new VaultError('revision-conflict');
  });

  TestBed.configureTestingModule({
    providers: [{ provide: LedgerStore, useValue: { ready, ledger, revision, update, guardReady: () => ready } }],
  });

  const fixture = TestBed.createComponent(LocalImport);

  await fixture.whenStable();

  const xml = `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="I"
    MetodoPago="PUE" Total="250.00" Moneda="MXN" Fecha="2026-12-14T12:00:00">
    <c:Emisor Rfc="${issuer}"/><c:Receptor Rfc="${recipient}"/>
    <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital"
      UUID="10000000-0000-4000-8000-000000000005"/></c:Complemento>
    </c:Comprobante>`;
  const select = () =>
    fixture.debugElement.query(By.css('input[type=file]')).triggerEventHandler('change', {
      isTrusted: true,
      target: { files: [new File([xml], 'invoice.xml')] },
    });
  const review = () =>
    fixture.debugElement.query(By.directive(ImportReview))?.componentInstance as ImportReview | undefined;

  select();

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(review()?.batch().groups[0].rows[0].kind).toBe('income');
  });

  const draft = review()!;
  const accountId = '10000000-0000-4000-8000-000000000001';
  const batch = {
    ...draft.batch(),
    groups: [
      {
        ...draft.batch().groups[0],
        account: { name: 'Synthetic account', currency: 'MXN' as const, openingMinor: '0' },
      },
    ],
  };
  const classified = await classifyImportReconciliation(draft.before(), batch, draft.options());
  const plan = await validateImportReconciliation(draft.before(), {
    ...classified,
    rows: classified.rows.map((entry) => ({ ...entry, decision: { action: 'post' } })),
  });

  draft.approved.emit({ plan, accountIds: [accountId] });

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.css('[role=alert]'))?.nativeElement.textContent).toContain(
      'Select the XML file again to review it with your current RFC.',
    );

    expect(review()).toBeUndefined();
  });

  select();

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(review()?.batch().groups[0].rows[0].kind).toBe('expense');
    expect(review()?.before().ownerRfc).toBe(recipient);
  });
});

const invoiceIssuer = 'ZZZ010101Z90';
const invoiceRecipient = 'QQQ010101Q90';

function invoiceFile(total = '250.00') {
  const xml = `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="I"
    MetodoPago="PUE" Total="${total}" Moneda="MXN" Fecha="2026-12-14T12:00:00">
    <c:Emisor Rfc="${invoiceIssuer}"/><c:Receptor Rfc="${invoiceRecipient}"/>
    <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital"
      UUID="10000000-0000-4000-8000-000000000005"/></c:Complemento>
    </c:Comprobante>`;

  return new File([xml], 'invoice.xml');
}

async function invoiceFixture() {
  const ledger = signal(emptyLedger());
  const revision = signal(4);
  const update = vi.fn(async (change: (current: ReturnType<typeof emptyLedger>) => ReturnType<typeof emptyLedger>) => {
    ledger.update(change);
    revision.update((value) => value + 1);
  });

  TestBed.configureTestingModule({
    providers: [
      FinanceSaveNotice,
      { provide: Session, useValue: { operationVersion: signal(0) } },
      { provide: LedgerStore, useValue: { ready, ledger, revision, update, guardReady: () => ready } },
    ],
  });

  const fixture = TestBed.createComponent(LocalImport);
  const applied = vi.fn();

  fixture.componentInstance.applied.subscribe(applied);

  await fixture.whenStable();

  const select = (file: File) =>
    fixture.debugElement.query(By.css('input[type=file]')).triggerEventHandler('change', {
      isTrusted: true,
      target: { files: [file], value: file.name },
    });
  const saveRfc = (value: string) => {
    const field = fixture.debugElement.query(By.css('input[name=rfc]'));
    const form = fixture.debugElement.query(By.css('form:has(input[name=rfc])'));

    field.nativeElement.value = value;
    form.triggerEventHandler('submit', { isTrusted: true, preventDefault: vi.fn() });
  };
  const review = () =>
    fixture.debugElement.query(By.directive(ImportReview))?.componentInstance as ImportReview | undefined;

  return { fixture, applied, ledger, update, select, saveRfc, review };
}

it('rebuilds review for the retained invoice after each RFC save and preserves it after a failed save', async () => {
  const f = await invoiceFixture();

  f.select(invoiceFile());

  await vi.waitFor(() => expect(f.fixture.componentInstance.busy()).toBe(false));

  f.fixture.detectChanges();

  f.saveRfc(invoiceIssuer);

  await vi.waitFor(() => expect(f.fixture.componentInstance.busy()).toBe(false));

  f.fixture.detectChanges();

  const before = f.review()?.batch();

  f.review()?.importFiles.emit();
  f.fixture.detectChanges();

  expect(before?.groups[0].rows[0].kind).toBe('income');
  expect(f.fixture.nativeElement.textContent).toContain('Your RFC was saved.');

  f.update.mockRejectedValueOnce(new Error('synthetic save failure'));
  f.saveRfc(invoiceRecipient);

  await vi.waitFor(() => expect(f.fixture.componentInstance.busy()).toBe(false));

  f.fixture.detectChanges();

  expect(f.review()?.batch()).toBe(before);
  expect(f.fixture.nativeElement.textContent).toContain('We couldn’t save your RFC. Try again.');

  f.saveRfc(invoiceRecipient);

  await vi.waitFor(() => expect(f.fixture.componentInstance.busy()).toBe(false));

  f.fixture.detectChanges();

  expect(f.review()?.batch().groups[0].rows[0].kind).toBe('expense');
  expect(f.review()?.before().ownerRfc).toBe(invoiceRecipient);
  expect(f.update).toHaveBeenCalledTimes(3);
  expect(f.ledger().movements).toEqual([]);
  expect(f.applied).not.toHaveBeenCalled();

  f.review()?.rejected.emit();

  await vi.waitFor(() => expect(f.fixture.componentInstance.busy()).toBe(false));

  f.fixture.detectChanges();

  expect(f.review()).toBeUndefined();
  expect(f.fixture.debugElement.query(By.css('input[name=rfc]'))).toBeNull();
});

it('reviews the newer file with the saved RFC when the file changes during the save', async () => {
  const f = await invoiceFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  f.select(invoiceFile());

  await vi.waitFor(() => expect(f.fixture.componentInstance.busy()).toBe(false));

  f.fixture.detectChanges();

  const update = f.update.getMockImplementation()!;

  f.update.mockImplementationOnce(async (change) => {
    await gate;

    await update(change);
  });

  f.saveRfc(invoiceIssuer);
  f.fixture.detectChanges();

  const picker = f.fixture.debugElement.query(By.css('input[type=file]'));

  expect(picker.nativeElement.disabled).toBe(false);
  f.select(invoiceFile('90.00'));
  release();

  await vi.waitFor(() => expect(f.fixture.componentInstance.busy()).toBe(false));

  f.fixture.detectChanges();

  expect(f.review()?.batch().groups[0].rows[0]).toMatchObject({ kind: 'income', amountMinor: '9000' });
  expect(f.update).toHaveBeenCalledOnce();
  expect(f.ledger().movements).toEqual([]);
  expect(f.applied).not.toHaveBeenCalled();
});

it.each(['clear', 'destroy'])(
  'does not reread an invoice if the user triggers %s during an RFC save',
  async (action) => {
    const f = await invoiceFixture();
    const invoice = invoiceFile();
    const read = vi.spyOn(invoice, 'arrayBuffer');

    f.select(invoice);

    await vi.waitFor(() => expect(f.fixture.componentInstance.busy()).toBe(false));

    f.fixture.detectChanges();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    f.update.mockImplementationOnce(() => gate);
    f.saveRfc(invoiceIssuer);

    if (action === 'clear') {
      f.review()?.rejected.emit();
    } else {
      f.fixture.destroy();
    }

    release();

    await vi.waitFor(() => expect(f.fixture.componentInstance.busy()).toBe(false));

    expect(read).toHaveBeenCalledOnce();
    expect(f.update).toHaveBeenCalledOnce();
    expect(f.applied).not.toHaveBeenCalled();

    if (!(action === 'clear')) {
      return;
    }

    f.fixture.detectChanges();
    expect(f.review()).toBeUndefined();
  },
);

it.each(['invoice import', 'RFC update'])(
  'reports an interrupted %s after closing the import screen',
  async (action) => {
    const f = await invoiceFixture();
    const notice = TestBed.inject(FinanceSaveNotice);
    let reject!: (error: VaultError) => void;
    const save = new Promise<void>((_, fail) => {
      reject = fail;
    });

    f.update.mockReturnValueOnce(save);
    f.select(invoiceFile());

    await vi.waitFor(() => {
      f.fixture.detectChanges();
      expect(f.review()).toBeDefined();
    });

    if (action === 'RFC update') {
      f.saveRfc(invoiceIssuer);
    } else {
      const draft = f.review()!;
      const batch = {
        ...draft.batch(),
        groups: [
          {
            ...draft.batch().groups[0],
            account: { name: 'Synthetic account', currency: 'MXN' as const, openingMinor: '0' },
          },
        ],
      };
      const classified = await classifyImportReconciliation(draft.before(), batch, draft.options());
      const plan = await validateImportReconciliation(draft.before(), {
        ...classified,
        rows: classified.rows.map((entry) => ({ ...entry, decision: { action: 'skip' } })),
      });

      draft.approved.emit({ plan, accountIds: ['10000000-0000-4000-8000-000000000001'] });
    }

    await vi.waitFor(() => expect(f.update).toHaveBeenCalledOnce());

    f.fixture.destroy();
    reject(new VaultError('stale-operation'));

    await vi.waitFor(() => expect(notice.message()).toBe('Your change wasn’t saved. Try again in Personal.'));
  },
);
