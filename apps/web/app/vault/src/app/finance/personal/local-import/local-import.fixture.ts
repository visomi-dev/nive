import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { emptyLedger } from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';
import { expect, vi } from 'vitest';

import { FinanceSaveNotice } from '../../finance-save-notice';
import { ImportReview } from '../import-review/import-review';
import { LedgerStore } from '../ledger-store';

import { LocalImport } from './local-import';

const ready = () => true;

export const invoiceIssuer = 'ZZZ010101Z90';
export const invoiceRecipient = 'QQQ010101Q90';

export function invoiceFile(
  total = '250.00',
  { name = 'invoice.xml', folio = '10000000-0000-4000-8000-000000000005', currency = 'MXN' } = {},
) {
  const xml = `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="I"
    MetodoPago="PUE" Total="${total}" Moneda="${currency}" Fecha="2026-12-14T12:00:00">
    <c:Emisor Rfc="${invoiceIssuer}"/><c:Receptor Rfc="${invoiceRecipient}"/>
    <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital"
      UUID="${folio}"/></c:Complemento>
    </c:Comprobante>`;

  return new File([xml], name);
}

export async function invoiceFixture(initial = emptyLedger()) {
  const ledger = signal(initial);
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

  await vi.waitFor(() => {
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.css('input[type=file]'))).not.toBeNull();
  });

  const select = (...files: File[]) =>
    fixture.debugElement.query(By.css('input[type=file]')).triggerEventHandler('change', {
      isTrusted: true,
      target: { files, value: files[0].name },
    });
  const saveRfc = (value: string) => {
    const field = fixture.debugElement.query(By.css('input[name=rfc]'));
    const form = fixture.debugElement.query(By.css('form:has(input[name=rfc])'));

    field.nativeElement.value = value;
    form.triggerEventHandler('submit', { isTrusted: true, preventDefault: vi.fn() });
  };
  const review = () =>
    fixture.debugElement.query(By.directive(ImportReview))?.componentInstance as ImportReview | undefined;

  return { fixture, applied, ledger, revision, update, select, saveRfc, review };
}
