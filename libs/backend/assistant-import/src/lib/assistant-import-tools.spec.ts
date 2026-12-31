import { maxImportFileBytes, maxStatementFileRows } from '@nive/finance';
import { expect, it, vi } from 'vitest';

import { type AssistantImportDocument, createAssistantImportTools } from './assistant-import-tools';

const document = 'source';
const input = { document };
const signal = new AbortController().signal;
const header = 'date,amount\n';
const firstRow = '2026-11-04,-24.50\n';
const mapping = { date: 0, dateFormat: 'yyyy-mm-dd', amount: 1, fixedCurrency: 'MXN' };

function source(text: string, format: AssistantImportDocument['format'] = 'csv'): AssistantImportDocument {
  return { handle: document, format, read: async () => new TextEncoder().encode(text).buffer };
}

it('only reads the server-provided handle and passes the size limit and signal to its reader', async () => {
  const read = vi.fn(source(header + firstRow).read);
  const [preview, rows] = createAssistantImportTools({ handle: document, format: 'csv', read });

  await expect(preview.run({ document: 'other' }, { signal })).resolves.toEqual({ error: 'invalid_input' });

  await expect(rows.run({ document, path: '/tmp/file.csv', mapping }, { signal })).resolves.toEqual({
    error: 'invalid_input',
  });

  await expect(rows.run({ document, ownerRfc: 'AAA010101AAA', mapping }, { signal })).resolves.toEqual({
    error: 'invalid_input',
  });

  expect(read).not.toHaveBeenCalled();

  await expect(preview.run(input, { signal })).resolves.toMatchObject({ format: 'csv' });

  expect(read).toHaveBeenCalledExactlyOnceWith({ signal, maxBytes: maxImportFileBytes });
});

it('accepts the statement row limit, preserves the last position, and keeps the preview bounded', async () => {
  const [preview, read] = createAssistantImportTools(source(header + firstRow.repeat(maxStatementFileRows)));
  const result = await read.run({ document, mapping }, { signal });

  expect(result).toHaveProperty('rows.length', maxStatementFileRows);
  expect(result).toHaveProperty(`rows.${maxStatementFileRows - 1}.file.position.row`, maxStatementFileRows + 1);

  await expect(preview.run(input, { signal })).resolves.toHaveProperty('tables.0.rows.length', 5);
});

it('keeps mapping, sheet and delimiter errors distinct', async () => {
  const [, read] = createAssistantImportTools(source(header + firstRow));
  const [ambiguous] = createAssistantImportTools(source('date,amount;note\n2026-11-04,24.50;samples'));

  await expect(read.run(input, { signal })).resolves.toEqual({ error: 'file_mapping_invalid' });

  await expect(read.run({ document, mapping, sheet: 'absent' }, { signal })).resolves.toEqual({
    error: 'file_sheet_required',
  });

  await expect(ambiguous.run(input, { signal })).resolves.toEqual({ error: 'file_delimiter_ambiguous' });

  await expect(ambiguous.run({ document, delimiter: ',' }, { signal })).resolves.toMatchObject({ format: 'csv' });
});

it('returns controlled outcomes for storage errors and cancellation', async () => {
  const read = vi.fn<AssistantImportDocument['read']>().mockRejectedValue(new Error('synthetic storage details'));
  const [preview] = createAssistantImportTools({ handle: document, format: 'csv', read });

  await expect(preview.run(input, { signal })).resolves.toEqual({ error: 'file_read_invalid' });

  const cancelled = new AbortController();

  read.mockImplementationOnce(async () => {
    cancelled.abort(new Error('synthetic abort details'));

    return new TextEncoder().encode(header + firstRow).buffer;
  });

  await expect(preview.run(input, { signal: cancelled.signal })).resolves.toEqual({ status: 'cancelled' });

  await expect(preview.run(input, { signal: cancelled.signal })).resolves.toEqual({ status: 'cancelled' });

  expect(read).toHaveBeenCalledTimes(2);
});

it('skips Tipo T XML and flags unresolved RFC for an invoice from the same parties', async () => {
  const xml = `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="T"
    MetodoPago="PUE" Fecha="2026-11-04T10:00:00" Moneda="MXN" Total="24.50">
    <c:Emisor Rfc="AAA010101AAA"/>
    <c:Receptor Rfc="ZZZ010101ZZZ"/>
  </c:Comprobante>`;
  const [previewTransfer, readTransfer] = createAssistantImportTools(source(xml, 'cfdi'));
  const [, readInvoice] = createAssistantImportTools(
    source(xml.replace('TipoDeComprobante="T"', 'TipoDeComprobante="I"'), 'cfdi'),
  );

  await expect(previewTransfer.run(input, { signal })).resolves.toEqual({ format: 'cfdi', rowCount: 0, skipped: 1 });

  await expect(readTransfer.run(input, { signal })).resolves.toMatchObject({ rows: [], skipped: 1 });

  await expect(readInvoice.run(input, { signal })).resolves.toMatchObject({
    rows: [{ kind: null, needsReview: true, cfdiNeedsOwnerRfc: true }],
    skipped: 0,
  });
});
