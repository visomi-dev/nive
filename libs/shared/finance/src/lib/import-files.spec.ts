import { readFile } from 'node:fs/promises';

import { DOMParser, onErrorStopParsing } from '@xmldom/xmldom';
import { strToU8, unzipSync, zipSync } from 'fflate';

import { readImportCfdi } from './import-file-cfdi';
import { mapImportTable, readImportCsv, readImportWorkbook } from './import-file-table';
import { applyImportReconciliation } from './import-reconciliation-apply';
import {
  classifyImportReconciliation,
  validateImportReconciliation,
  type ImportReconciliationDecision,
} from './import-reconciliation';
import {
  addAccount,
  editMovement,
  emptyLedger,
  ledgerSchema,
  parseLedger,
  postMovement,
  voidMovement,
  type Ledger,
} from './ledger';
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
        <p:Pago FechaPago="2026-11-10T16:05:00" MonedaP="MXN" Monto="${amount}"><p:DoctoRelacionado IdDocumento="${invoiceId}"
          MonedaDR="MXN" ImpPagado="${amount}"/></p:Pago>
      </p:Pagos>
    </a:Complemento></a:Comprobante>`;
}

it('saves and clears a normalized RFC through a reviewed finance plan', async () => {
  const ledger = parseLedger({ version: 2, accounts: [], movements: [] });
  const plan = changePlanSchema.parse({
    requestId: crypto.randomUUID(),
    operations: [{ kind: 'set_owner_rfc', rfc: owner.toLowerCase() }],
  });
  const digest = await changePlanDigest(plan);
  const saved = await applyChangePlan(ledger, plan, digest, () => crypto.randomUUID());
  const reopened = ledgerSchema.parse(JSON.parse(JSON.stringify(saved.ledger)));

  expect(reopened).toMatchObject({ version: 4, ownerRfc: owner });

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

function draft(ledger: Ledger, rows: ImportRow[]) {
  const batch = { requestId: crypto.randomUUID(), groups: [{ account: { id: accountId }, rows, budgets: [] }] };
  const options = rows.map((row, index) => ({
    position: { group: 1, row: index + 1 },
    movementId: crypto.randomUUID(),
    file: {
      kind: 'file' as const,
      digest: (row.source.reference ?? '').replaceAll('-', '').padEnd(64, '0'),
      position: { row: row.source.row ?? 1 },
    },
  }));

  return classifyImportReconciliation(ledger, batch, options);
}

async function approve(
  ledger: Ledger,
  rows: ImportRow[],
  action: 'post' | 'skip' | ImportReconciliationDecision = 'post',
) {
  const reviewed = await draft(ledger, rows);
  const decision = typeof action === 'string' ? { action } : action;
  const plan = await validateImportReconciliation(ledger, {
    ...reviewed,
    rows: reviewed.rows.map((row) => (row.recordedOutcome ? row : { ...row, decision })),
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
  expect(paid).toMatchObject({
    cfdi: { type: 'payment', allocations: [{ invoice: invoiceId, amountMinor: '6247' }] },
    kind: null,
    needsReview: false,
  });

  const settled = await approve(before, [paid]);

  expect(settled.movements).toMatchObject([
    {
      movement: { kind: 'income', date: '2026-11-10', amountMinor: '6247' },
      sources: [{ reference: paymentId }],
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

it('links a CFDI payment to a matching bank movement without posting cash again', async () => {
  const [pending] = parse(invoice('I', 'PPD')).rows;
  const [paid] = parse(payment('4.0', '50.00')).rows;
  const movementId = crypto.randomUUID();
  const open = await approve(empty(), [pending]);
  const before = postMovement(
    open,
    movementId,
    {
      accountId,
      kind: 'income',
      amountMinor: '5000',
      date: '2026-11-10',
      note: 'Synthetic bank deposit',
    },
    'Sales',
  );

  const proposed = await draft(before, [paid]);

  expect(proposed.rows[0]).toMatchObject({
    allowedChoices: ['skip', 'link'],
    candidateIds: [movementId],
  });
  const settled = await approve(before, [paid], { action: 'link', targetId: movementId });

  expect(settled.movements).toMatchObject([
    {
      id: movementId,
      movement: before.movements[0].movement,
      category: 'Sales',
      sources: [{ reference: paymentId }],
    },
  ]);
  expect(settled.pendingCfdi?.[0].payments).toMatchObject([{ movementId, amountMinor: '5000' }]);
  expect(settled.imports.at(-1)?.rowOutcomes).toMatchObject([{ movementId, outcome: 'link' }]);

  const [corrected] = parse(payment('4.0', '50.00', crypto.randomUUID())).rows;
  const [remaining] = parse(payment('4.0', '30.00', crypto.randomUUID())).rows;
  const noteOnly = editMovement(settled, movementId, { note: 'Corrected note' });
  const edited = editMovement(noteOnly, movementId, { amountMinor: '2000' });

  await expect(approve(noteOnly, [remaining])).rejects.toThrow('import_decision_invalid');

  await expect(approve(edited, [remaining])).resolves.toMatchObject({
    movements: [{ movement: { amountMinor: '2000' } }, { movement: { amountMinor: '3000' } }],
  });

  const restored = editMovement(edited, movementId, { amountMinor: '5000' });

  const restoredDraft = await draft(restored, [remaining]);

  expect(restoredDraft.rows[0].allowedChoices).toEqual(['post', 'skip']);

  // Existing allocations without a link revision still release after an edit.
  const legacy = structuredClone(edited);

  delete legacy.pendingCfdi![0].payments[0].movementRevision;

  const legacyDraft = await draft(legacy, [remaining]);

  expect(legacyDraft.rows[0].allowedChoices).toEqual(['post', 'skip']);

  const voided = voidMovement(settled, movementId);
  const next = await approve(voided, [corrected]);

  expect(next.movements).toMatchObject([{ voided: true }, { movement: { amountMinor: '5000' } }]);
});

it('rejects combined payments above the balance or with a skipped invoice at review time', async () => {
  const [pending] = parse(invoice('I', 'PPD').replace('62.4700', '100')).rows;
  const [first] = parse(payment('4.0', '60')).rows;
  const [second] = parse(payment('4.0', '60', crypto.randomUUID())).rows;
  const ledger = empty();
  const proposed = await draft(ledger, [first, second, pending]);
  const selected = proposed.rows.map((row) => ({ ...row, decision: { action: 'post' } }));

  expect(proposed.rows.every(({ allowedChoices }) => allowedChoices.includes('post'))).toBe(true);

  await expect(validateImportReconciliation(ledger, { ...proposed, rows: selected })).rejects.toThrow(
    'cfdi_payment_selection_invalid',
  );

  selected[1].decision.action = 'skip';

  await expect(validateImportReconciliation(ledger, { ...proposed, rows: selected })).resolves.toBeDefined();

  selected[2].decision.action = 'skip';

  await expect(validateImportReconciliation(ledger, { ...proposed, rows: selected })).rejects.toThrow(
    'cfdi_payment_selection_invalid',
  );
});

function splitPayment(secondInvoiceId: string) {
  return payment('4.0', '50.00').replace(
    'ImpPagado="50.00"/>',
    `ImpPagado="30.00"/><p:DoctoRelacionado IdDocumento="${secondInvoiceId}" MonedaDR="MXN" ImpPagado="20.00"/>`,
  );
}

it.each(['existing', 'batch', 'none'])('settles all allocations in one payment with %s matching cash', async (cash) => {
  const secondInvoiceId = crypto.randomUUID();
  const [first] = parse(invoice('I', 'PPD')).rows;
  const [second] = parse(invoice('I', 'PPD').replace(invoiceId, secondInvoiceId)).rows;
  const {
    rows: [paid],
  } = parse(splitPayment(secondInvoiceId));
  const bank: ImportRow = { ...paid, cfdi: undefined, kind: 'income', source: { format: 'csv' } };
  const unposted = await approve(empty(), [first, second]);
  let before = unposted;

  if (cash === 'existing') {
    const imported = await approve(unposted, [bank]);

    before = imported;
  }

  const draftPlan = await draft(before, cash === 'batch' ? [paid, bank] : [paid]);
  const targetId = before.movements[0]?.id ?? draftPlan.rowOptions[1]?.movementId;
  const choices = targetId ? ['skip', 'link'] : ['post', 'skip'];

  expect(paid.amountMinor).toBe('5000');
  expect(draftPlan.rows[0]).toMatchObject({
    allowedChoices: choices,
    candidateIds: targetId ? [targetId] : [],
    paymentKind: 'income',
  });

  const reviewed = {
    ...draftPlan,
    rows: draftPlan.rows.map((entry) => ({ ...entry, decision: { action: 'post' } })),
  };

  if (targetId) {
    await expect(validateImportReconciliation(before, reviewed)).rejects.toThrow('import_decision_invalid');

    const link = { ...reviewed.rows[0], decision: { action: 'link', targetId } };

    if (cash === 'batch') {
      await expect(
        validateImportReconciliation(before, {
          ...reviewed,
          rows: [link, { ...reviewed.rows[1], decision: { action: 'skip' } }],
        }),
      ).rejects.toThrow('match_invalid');
    }

    reviewed.rows[0] = link;
  }

  const approved = await validateImportReconciliation(before, reviewed);
  const settled = await applyImportReconciliation(before, approved, [accountId]);

  expect(settled.movements).toHaveLength(1);
  expect(settled.movements[0].movement.amountMinor).toBe('5000');
  const movementId = settled.movements[0].id;

  expect(settled.pendingCfdi?.map(({ payments }) => payments)).toMatchObject([
    [{ amountMinor: '3000', movementId }],
    [{ amountMinor: '2000', movementId }],
  ]);

  const changed = editMovement(settled, movementId, { date: '2026-11-11' });
  const [retry] = parse(splitPayment(secondInvoiceId).replace(paymentId, crypto.randomUUID())).rows;

  const changedDraft = await draft(changed, [retry]);

  expect(changedDraft.rows[0].allowedChoices).toEqual(['post', 'skip']);
});

it('keeps separate Pago entries distinct within one complement', async () => {
  const [pending] = parse(invoice('I', 'PPD')).rows;
  const document = payment('4.0', '20.00');
  const secondPago = document.match(/<p:Pago .*?<\/p:Pago>/s)![0].replaceAll('20.00', '30.00');
  const { rows } = parse(document.replace('</p:Pagos>', `${secondPago}</p:Pagos>`));
  const settled = await approve(empty(), [pending, ...rows]);

  expect(settled.movements.map(({ movement }) => movement.amountMinor)).toEqual(['2000', '3000']);
  expect(settled.pendingCfdi?.[0].payments.map(({ row }) => row)).toEqual([1, 2]);
});

it.each([
  ['USD', 'MXN', 'MXN'],
  ['MXN', 'MXN', 'USD'],
  ['CAD', 'CAD', 'MXN'],
] as const)('defers cash in %s for an allocation in %s and account in %s', async (cash, allocation, account) => {
  const [paid] = parse(
    payment('4.0', '10.00')
      .replace('MonedaP="MXN"', `MonedaP="${cash}"`)
      .replace('MonedaDR="MXN" ImpPagado="10.00"', `MonedaDR="${allocation}" ImpPagado="50.00"`),
  ).rows;
  const [pending] = parse(invoice('I', 'PPD').replace('Moneda="MXN"', `Moneda="${account}"`)).rows;
  const ledger = await approve(
    addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: account, openingMinor: '0' }),
    [pending],
  );
  const proposed = await draft(ledger, [paid]);

  expect(paid.amountMinor).toBe(cash === 'CAD' ? null : '1000');
  expect(proposed.rows[0]).toMatchObject({ reason: 'cfdi_payment_currency_mismatch', allowedChoices: ['skip'] });

  await expect(approve(ledger, [paid])).rejects.toThrow('import_decision_invalid');

  await expect(approve(ledger, [paid], { action: 'link', targetId: crypto.randomUUID() })).rejects.toThrow(
    'import_decision_invalid',
  );

  const skipped = await approve(ledger, [paid], 'skip');

  expect(skipped.imports.at(-1)?.rowOutcomes).toMatchObject([{ outcome: 'deferred' }]);
  expect(skipped.movements).toEqual([]);
});

it('requires matching allocation totals and a single invoice direction for each payment', async () => {
  const secondInvoiceId = crypto.randomUUID();
  const [first] = parse(invoice('I', 'PPD')).rows;
  const [second] = parse(invoice('I', 'PPD', '4.0', true).replace(invoiceId, secondInvoiceId)).rows;
  const [paid] = parse(splitPayment(secondInvoiceId)).rows;
  const [wrongTotal] = parse(splitPayment(secondInvoiceId).replace('Monto="50.00"', 'Monto="51.00"')).rows;
  const ledger = await approve(empty(), [first, second]);
  const mixed = await draft(ledger, [paid]);
  const mismatch = await draft(ledger, [wrongTotal]);

  expect(mixed.rows[0]).toMatchObject({
    reason: 'cfdi_payment_unmatched',
    allowedChoices: ['skip'],
  });
  expect(mismatch.rows[0]).toMatchObject({
    reason: 'cfdi_payment_total_mismatch',
    allowedChoices: ['skip'],
  });
});

it.each([
  ['PUE', null],
  ['PUE', 'CCC010101C99'],
  ['PPD', null],
  ['PPD', 'CCC010101C99'],
])('defers a %s skip when the configured RFC is %s', async (method, configuredRfc) => {
  const xml = invoice('I', method);
  const deferred = await approve(empty(), parse(xml, configuredRfc).rows, 'skip');

  expect(deferred.imports[0].rowOutcomes).toMatchObject([{ outcome: 'deferred' }]);
  const plan = changePlanSchema.parse({
    requestId: crypto.randomUUID(),
    operations: [{ kind: 'set_owner_rfc', rfc: owner }],
  });
  const digest = await changePlanDigest(plan);
  const { ledger } = await applyChangePlan(deferred, plan, digest, () => crypto.randomUUID());
  const next = await approve(ledger, parse(xml, ledger.ownerRfc).rows);

  expect(next.imports.at(-1)?.rowOutcomes).toMatchObject([{ outcome: method === 'PPD' ? 'pending' : 'post' }]);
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
  expect(() => mapImportTable(readImportCsv(`date,amount\n${'5/2/26,-0.09\n'.repeat(51)}`), mapping)).toThrow(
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

async function workbookFiles() {
  const bytes = await readFile(new URL('../../fixtures/synthetic-statement.xlsx', import.meta.url));

  return unzipSync(bytes);
}

it.each(['BM3', 'B102'])('rejects a sparse XLSX whose actual cell %s exceeds the preflight limits', async (cell) => {
  const files = await workbookFiles();

  files['xl/worksheets/sheet1.xml'] = strToU8(
    `<worksheet><dimension ref="A1:B3"/><sheetData><row r="3"><c r="${cell}"><v>1</v></c></row></sheetData></worksheet>`,
  );

  await expect(readImportWorkbook(Uint8Array.from(zipSync(files)).buffer)).rejects.toThrow('file_table_invalid');
});

it.each([0, 6])('rejects false ZIP expansion sizes at compression level %s', async (level) => {
  const files = await workbookFiles();
  const zip = Uint8Array.from(zipSync(files, { level: level as 0 | 6 }));
  const view = new DataView(zip.buffer);
  const directory = view.getUint32(zip.length - 22 + 16, true);

  view.setUint32(directory + 24, 1, true);

  await expect(readImportWorkbook(zip.buffer)).rejects.toThrow('file_table_invalid');
});

it('normalizes exact worksheet decimals and exponents before checking currency precision', async () => {
  const files = await workbookFiles();

  files['xl/worksheets/sheet1.xml'] = strToU8(`<worksheet><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row>
    ${['1.2300', '1E-2', '123E-3', '1E+1000000']
      .map(
        (value, index) =>
          `<row r="${index + 2}"><c r="A${index + 2}" t="inlineStr"><is><t>2026-11-10</t></is></c><c r="B${index + 2}"><v>${value}</v></c></row>`,
      )
      .join('')}
    </sheetData></worksheet>`);
  const [table] = await readImportWorkbook(Uint8Array.from(zipSync(files)).buffer);

  expect(
    mapImportTable(table, { date: 0, dateFormat: 'yyyy-mm-dd', amount: 1, fixedCurrency: 'MXN' }).map(
      ({ amountMinor }) => amountMinor,
    ),
  ).toEqual(['123', '1', null, null]);
});
