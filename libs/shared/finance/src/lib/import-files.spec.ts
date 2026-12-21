import { readFile } from 'node:fs/promises';

import { DOMParser, onErrorStopParsing } from '@xmldom/xmldom';

import { readImportCfdi } from './import-file-cfdi';
import { mapImportTable, readImportCsv, readImportWorkbook } from './import-file-table';
import { applyImportReconciliation } from './import-reconciliation-apply';
import { classifyImportReconciliation, validateImportReconciliation } from './import-reconciliation';
import { addAccount, emptyLedger, ledgerSchema, type Ledger } from './ledger';
import { applyChangePlan, changePlanDigest, changePlanSchema } from './change-plan';
import type { ImportRow } from './imports';

const owner = 'ZZZ010101Z90';
const other = 'QQQ010101Q90';
const invoiceId = '10000000-0000-4000-8000-000000000001';
const paymentId = '10000000-0000-4000-8000-000000000002';
const accountId = '10000000-0000-4000-8000-000000000003';

function parse(xml: string, rfc: string | null = owner) {
  return readImportCfdi(
    xml,
    (text) => new DOMParser({ onError: onErrorStopParsing }).parseFromString(text, 'application/xml'),
    rfc,
  );
}

function stamp(id: string) {
  return `<t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital" UUID="${id}"/>`;
}

function invoice(type = 'I', method = 'PUE', version = '4.0', received = false) {
  const methodName = version === '4.0' ? 'MetodoPago' : 'metodoDePago';

  return `<a:Comprobante xmlns:a="http://www.sat.gob.mx/cfd/${version[0]}" Version="${version}"
    TipoDeComprobante="${type}" ${methodName}="${method}" Moneda="MXN" Total="62.4700" Fecha="2026-10-12T10:41:00">
    <a:Emisor Rfc="${received ? other : owner}"/><a:Receptor Rfc="${received ? owner : other}"/>
    <a:Conceptos><a:Concepto Descripcion="Synthetic paper"/><a:Concepto Descripcion="Synthetic pens"/></a:Conceptos>
    <a:Complemento>${stamp(invoiceId)}</a:Complemento></a:Comprobante>`;
}

function payment(version = '4.0', amount = '62.47', id = paymentId) {
  const pagos = version === '4.0' ? 'Pagos20' : 'Pagos';
  const pagosVersion = version === '4.0' ? '2.0' : '1.0';

  return `<a:Comprobante xmlns:a="http://www.sat.gob.mx/cfd/${version[0]}" Version="${version}" TipoDeComprobante="P">
    <a:Emisor Rfc="${owner}"/><a:Receptor Rfc="${other}"/>
    <a:Complemento>${stamp(id)}
      <p:Pagos xmlns:p="http://www.sat.gob.mx/${pagos}" Version="${pagosVersion}">
        <p:Pago FechaPago="2026-11-10T16:05:00"><p:DoctoRelacionado IdDocumento="${invoiceId}"
          MonedaDR="MXN" ImpPagado="${amount}"/></p:Pago>
      </p:Pagos>
    </a:Complemento></a:Comprobante>`;
}

it('saves and clears a normalized RFC through a reviewed finance plan', async () => {
  const ledger = emptyLedger();
  const plan = changePlanSchema.parse({
    requestId: crypto.randomUUID(),
    operations: [{ kind: 'set_owner_rfc', rfc: owner.toLowerCase() }],
  });
  const digest = await changePlanDigest(plan);
  const saved = await applyChangePlan(ledger, plan, digest, () => crypto.randomUUID());
  const reopened = ledgerSchema.parse(JSON.parse(JSON.stringify(saved.ledger)));

  expect(reopened.ownerRfc).toBe(owner);

  const clear = changePlanSchema.parse({
    requestId: crypto.randomUUID(),
    operations: [{ kind: 'set_owner_rfc', rfc: null }],
  });
  const clearDigest = await changePlanDigest(clear);
  const cleared = await applyChangePlan(reopened, clear, clearDigest, () => crypto.randomUUID());

  expect(cleared.ledger.ownerRfc).toBeUndefined();
});

it('derives invoice, credit note and payroll direction from the owner and keeps the invoice total', () => {
  expect(parse(invoice()).rows[0]).toMatchObject({
    kind: 'income',
    date: '2026-10-12',
    amountMinor: '6247',
    needsReview: false,
    note: 'Synthetic paper · Synthetic pens',
  });
  expect(parse(invoice('I', 'PUE', '4.0', true)).rows[0].kind).toBe('expense');
  expect(parse(invoice('E')).rows[0].kind).toBe('expense');
  expect(parse(invoice('E', 'PUE', '4.0', true)).rows[0].kind).toBe('income');
  expect(parse(invoice('N', 'PUE', '4.0', true)).rows[0].kind).toBe('income');
  expect(parse(invoice('N')).rows[0]).toMatchObject({ kind: null, needsReview: true });
  expect(parse(invoice(), null).rows[0]).toMatchObject({ kind: null, needsReview: true });
  expect(parse(invoice(), 'CCC010101C99').rows[0]).toMatchObject({ kind: null, needsReview: true });
  expect(parse(invoice('T'))).toEqual({ rows: [], skipped: 1 });
});

it('rejects malformed XML, DTDs, entity declarations, and incorrect SAT namespaces', () => {
  for (const xml of [
    invoice().replace('</a:Comprobante>', ''),
    `<!DOCTYPE a:Comprobante [<!ENTITY n "Synthetic">]>${invoice()}`,
    `<!ENTITY n "Synthetic">${invoice()}`,
    invoice().replace('/cfd/4', '/cfd/3'),
    payment().replace('/Pagos20', '/Pagos'),
  ]) {
    expect(() => parse(xml)).toThrow();
  }
});

async function approve(ledger: Ledger, rows: ImportRow[], action: 'post' | 'skip' = 'post') {
  const batch = { requestId: crypto.randomUUID(), groups: [{ account: { id: accountId }, rows, budgets: [] }] };
  const options = rows.map((row, index) => ({
    position: { group: 1, row: index + 1 },
    movementId: crypto.randomUUID(),
    file: {
      kind: 'file' as const,
      digest: (row.source.reference ?? '').replaceAll('-', '').padEnd(64, '0'),
      position: { row: 1 },
    },
  }));
  const draft = await classifyImportReconciliation(ledger, batch, options);
  const plan = await validateImportReconciliation(ledger, {
    ...draft,
    rows: draft.rows.map((row) => (row.recordedOutcome ? row : { ...row, decision: { action } })),
  });

  return applyImportReconciliation(ledger, plan, [accountId]);
}

const empty = () =>
  addAccount(emptyLedger(), accountId, { name: 'Synthetic statement', currency: 'MXN', openingMinor: '0' });

it.each(['4.0', '3.3'])('settles PPD at the Pagos payment date for CFDI %s', async (version) => {
  const [pending] = parse(invoice('I', 'PPD', version)).rows;
  const [paid] = parse(payment(version)).rows;
  const before = await approve(empty(), [pending]);

  expect(before.movements).toHaveLength(0);
  expect(before.pendingCfdi?.[0]).toMatchObject({ uuid: invoiceId, amountMinor: '6247', payments: [] });
  expect(paid).toMatchObject({ cfdi: { type: 'payment', invoice: invoiceId }, kind: null, needsReview: false });

  const settled = await approve(before, [paid]);

  expect(settled.movements).toMatchObject([
    {
      movement: { kind: 'income', date: '2026-11-10', amountMinor: '6247' },
      sources: [{ reference: invoiceId }, { reference: paymentId }],
    },
  ]);
  const replay = await approve(settled, [paid]);
  const combined = await approve(empty(), [paid, pending]);

  expect(replay.movements).toHaveLength(1);
  expect(combined.movements).toHaveLength(1);
});

it('lets an unmatched payment be imported again after its invoice and rejects amounts above the balance', async () => {
  const [paid] = parse(payment('4.0', '12.47')).rows;
  const [pending] = parse(invoice('I', 'PPD')).rows;
  const deferred = await approve(empty(), [paid], 'skip');

  expect(deferred.movements).toHaveLength(0);
  expect(deferred.imports[0].rowOutcomes?.[0].outcome).toBe('deferred');

  const open = await approve(deferred, [pending]);
  const partial = await approve(open, [paid]);

  expect(partial.movements[0].movement.amountMinor).toBe('1247');
  const [excess] = parse(payment('4.0', '50.01', '10000000-0000-4000-8000-000000000004')).rows;

  await expect(approve(partial, [excess])).rejects.toThrow('import_decision_invalid');
});

it('maps BOM, semicolon, date formats, debit and credit columns and exact decimal comma amounts', () => {
  const table = readImportCsv(
    '\uFEFFFecha;Cargo;Abono;Concepto;Ref\r\n31/10/2026;1.234,50;;Papel;TEST-1\r\n01/11/2026;0;0,10;Abono;TEST-2\r\n31/02/2026;1,23;4,56;;',
  );
  const rows = mapImportTable(table, {
    date: 0,
    dateFormat: 'dd/mm/yyyy',
    debit: 1,
    credit: 2,
    fixedCurrency: 'MXN',
    note: 3,
    reference: 4,
    decimal: ',',
    thousands: '.',
  });

  expect(table.delimiter).toBe(';');
  expect(rows).toMatchObject([
    { date: '2026-10-31', kind: 'expense', amountMinor: '123450', note: 'Papel', needsReview: false },
    { date: '2026-11-01', kind: 'income', amountMinor: '10', needsReview: false },
    { date: null, kind: null, amountMinor: null, needsReview: true },
  ]);
  const mapping = { date: 0, dateFormat: 'd/m/yy' as const, amount: 1, fixedCurrency: 'MXN' as const };

  expect(mapImportTable(readImportCsv('date,amount\n5/2/26,-0.09'), mapping)[0]).toMatchObject({
    date: '2026-02-05',
    amountMinor: '9',
    kind: 'expense',
  });
  expect(() => mapImportTable(readImportCsv(`date,amount\n${'5/2/26,-0.09\n'.repeat(2001)}`), mapping)).toThrow(
    'file_rows_limit',
  );
});

it('reads raw XLSX numbers as exact decimal strings and keeps the worksheet and row index', async () => {
  const bytes = await readFile(new URL('../../fixtures/synthetic-statement.xlsx', import.meta.url));
  const [table] = await readImportWorkbook(Uint8Array.from(bytes).buffer);

  expect(mapImportTable(table, { date: 0, dateFormat: 'dd-mm-yyyy', amount: 1, fixedCurrency: 'MXN' })).toMatchObject([
    {
      source: { sheet: 'Synthetic bank', row: 3 },
      date: '2026-10-28',
      amountMinor: '9007199254740993',
      kind: 'expense',
    },
  ]);
});
