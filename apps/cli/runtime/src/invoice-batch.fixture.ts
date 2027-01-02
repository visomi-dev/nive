import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { postMovement, type Ledger } from '@nive/finance';
import { strToU8, zipSync } from 'fflate';

import { accountId, importFixture } from './finance-import.fixture';

export const ownerRfc = 'AAA010101A10';
const otherRfc = 'BBB010101B10';

export const folio = (number: number) => `a0000000-0000-4000-8000-${number.toString(16).padStart(12, '0')}`;

export function invoiceXml(
  uuid: string | null,
  {
    type = 'I',
    method = 'PUE',
    date = '2026-10-12',
    amount = '7.25',
    currency = 'MXN',
    note = 'Notebook',
    issuer = otherRfc,
    receiver = ownerRfc,
    complement = '',
  } = {},
) {
  return `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="${type}"
    MetodoPago="${method}" Fecha="${date}T12:00:00" Total="${amount}" Moneda="${currency}">
    <c:Emisor Rfc="${issuer}"/><c:Receptor Rfc="${receiver}"/>
    <c:Conceptos><c:Concepto Cantidad="1" Importe="${amount}" Descripcion="${note}"/></c:Conceptos>
    <c:Complemento>
      ${uuid ? `<t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital" UUID="${uuid}"/>` : ''}
      ${complement}
    </c:Complemento>
  </c:Comprobante>`;
}

export function paymentXml(uuid: string, invoice: string) {
  return invoiceXml(uuid, {
    type: 'P',
    amount: '0',
    currency: 'XXX',
    complement: `<p:Pagos xmlns:p="http://www.sat.gob.mx/Pagos20" Version="2.0">
      <p:Pago FechaPago="2026-11-12T16:05:00" MonedaP="MXN" Monto="7.25">
        <p:DoctoRelacionado IdDocumento="${invoice}" MonedaDR="MXN" ImpPagado="7.25"/>
      </p:Pago></p:Pagos>`,
  });
}

export function zip(files: Record<string, string | Uint8Array>) {
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, data]) => [name, typeof data === 'string' ? strToU8(data) : data]),
    ),
  );
}

export function zipHeaders(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  const directory = view.getUint32(end + 16, true);

  return { view, end, directory };
}

export async function writeInvoices(directory: string, files: Record<string, string | Uint8Array>) {
  for (const [name, data] of Object.entries(files)) {
    const path = join(directory, name);

    await mkdir(dirname(path), { recursive: true });

    await writeFile(path, data);
  }
}

export function invoiceVault() {
  const fixture = importFixture();

  fixture.save({ ...fixture.ledger(), ownerRfc });

  return fixture;
}

export function expense(
  ledger: Ledger,
  id: string,
  { account = accountId, date = '2026-10-12', note = 'Notebook', amount = '725' } = {},
) {
  return postMovement(ledger, id, { accountId: account, date, note, kind: 'expense', amountMinor: amount });
}

export function withFolio(ledger: Ledger, movementId: string, reference: string): Ledger {
  return {
    ...ledger,
    movements: ledger.movements.map((entry) =>
      entry.id === movementId ? { ...entry, sources: [{ format: 'cfdi', reference, row: 1 }] } : entry,
    ),
  };
}
