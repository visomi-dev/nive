import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { classifyImportReconciliation, emptyLedger, validateImportReconciliation } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { ImportReview } from '../import-review/import-review';
import { LedgerStore } from '../ledger-store';

import { LocalImport } from './local-import';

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

  expect(update).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), 4, undefined);
  expect(saved).not.toHaveBeenCalled();
  expect(review()?.before()).toBe(ledger());
  expect(review()?.options()[0].file).toEqual(identity);
});

it.each([
  { changeRfc: true, result: 'requires selecting the CFDI again after an RFC change' },
  { changeRfc: false, result: 'keeps the CFDI review after an unrelated change' },
])('$result', async ({ changeRfc }) => {
  const issuer = 'ZZZ010101Z90';
  const recipient = 'QQQ010101Q90';
  const ledger = signal({ ...emptyLedger(), ownerRfc: issuer });
  const revision = signal(4);
  const update = vi.fn(async () => {
    ledger.set({ ...emptyLedger(), ownerRfc: changeRfc ? recipient : issuer });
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
  const sourceFile = draft.options()[0].file;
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

  if (!changeRfc) {
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.debugElement.query(By.css('[role=alert]'))?.nativeElement.textContent).toContain(
        'Your data changed. Review the rows again before saving.',
      );

      expect(review()?.before()).toBe(ledger());
      expect(review()?.options()[0].file).toEqual(sourceFile);
      expect(review()?.batch().groups[0].rows[0].kind).toBe('income');
    });

    return;
  }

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
