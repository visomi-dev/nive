import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { addAccount } from '@nive/finance';

import { accountId, movementId, request } from './finance-import.fixture';
import { importMcpInvoices } from './invoice-batch-mcp';
import { selectInvoiceLinks } from './invoice-batch-review';
import { reviewInvoiceBatch, saveInvoiceBatch } from './invoice-batch-save';
import { expense, folio, invoiceVault, invoiceXml, writeInvoices } from './invoice-batch.fixture';
import { McpSession } from './mcp-session';

let root: string;
const terminalTestDirectory = 'unused-vault';

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-invoice-save-'));

  root = directory;
  vi.stubEnv('LC_ALL', 'en_US.UTF-8');
});

afterEach(async () => {
  vi.unstubAllEnvs();

  await rm(root, { recursive: true, force: true });
});

async function competingInvoiceReviews() {
  const fixture = invoiceVault();
  const other = folio(100);
  const otherExpense = folio(101);
  const ledger = addAccount(fixture.ledger(), other, { name: 'Synthetic card', currency: 'MXN', openingMinor: '0' });
  const firstDownload = join(root, 'first');
  const secondDownload = join(root, 'second');

  fixture.save(expense(expense(ledger, movementId), otherExpense, { account: other }));

  await Promise.all([
    writeInvoices(firstDownload, { 'a.xml': invoiceXml(folio(10)) }),
    writeInvoices(secondDownload, { 'b.xml': invoiceXml(folio(10), { note: 'Another download' }) }),
  ]);

  const review = (path: string) =>
    reviewInvoiceBatch(path, { directory: 'unused-vault', signal: request.signal, invoke: fixture.invoke });
  const [first, second] = await Promise.all([review(firstDownload), review(secondDownload)]);
  const links = selectInvoiceLinks(first.review.proposals, { invoice_1: movementId });
  const competing = selectInvoiceLinks(second.review.proposals, { invoice_1: otherExpense });

  return { fixture, first, second, links, competing, otherExpense };
}

it('rejects a second review of the same folio for an expense in a different account', async () => {
  const { fixture, first, second, links, competing } = await competingInvoiceReviews();

  await expect(saveInvoiceBatch(first, links)).resolves.toMatchObject({ linksSaved: 1 });

  await expect(saveInvoiceBatch(second, competing)).rejects.toThrow('plan_changed');

  expect(fixture.write).toHaveBeenCalledOnce();
});

it('rejects a competing folio write between save preparation and apply', async () => {
  const { fixture, first, second, links, competing, otherExpense } = await competingInvoiceReviews();

  fixture.beforeInvoiceApply.mockImplementationOnce(async () => {
    await saveInvoiceBatch(second, competing);
  });

  await expect(saveInvoiceBatch(first, links)).rejects.toThrow('plan_changed');

  expect(fixture.write).toHaveBeenCalledOnce();
  expect(fixture.ledger().movements.find(({ id }) => id === otherExpense)?.sources).toEqual([
    { format: 'cfdi', reference: folio(10), row: 1 },
  ]);
});

it('hands more than 20 doubtful invoices to the terminal without counts or a prompt', async () => {
  const fixture = invoiceVault();
  const path = join(root, "SAT's files");

  fixture.save(expense(fixture.ledger(), movementId));

  await writeInvoices(
    path,
    Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`${index}.xml`, invoiceXml(folio(index + 1))])),
  );

  await expect(
    importMcpInvoices({ path }, fixture.client, terminalTestDirectory, request, { invoke: fixture.invoke }),
  ).resolves.toEqual({
    status: 'terminal_required',
    command: `nive sat import '${root}/SAT'\\''s files'`,
  });

  expect(fixture.client.elicitInput).not.toHaveBeenCalled();
  expect(fixture.write).not.toHaveBeenCalled();
});

it('keeps originals only after approval and marks up to 20 problem file names as imported text', async () => {
  const fixture = invoiceVault();
  const session = new McpSession();
  const kept: { folio: string; movementId?: string; text: string }[] = [];

  fixture.save(expense(fixture.ledger(), movementId));

  await writeInvoices(root, {
    'a.xml': invoiceXml(folio(1)),
    'b.xml': invoiceXml(folio(2), { amount: '55' }),
    '.private.xml': 'ignored',
    ...Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`damaged-${index}.xml`, 'broken'])),
  });

  fixture.client.elicitInput.mockImplementationOnce(async () => {
    expect(kept).toEqual([]);

    return { action: 'accept', content: { invoice_1: movementId } };
  });

  const result = await session.run(request.signal, (_requiresApproval, markImportedText) =>
    importMcpInvoices(
      { path: root },
      fixture.client,
      terminalTestDirectory,
      { ...request, markImportedText },
      {
        invoke: fixture.invoke,
        originals: {
          keep: async (invoice, signal) => {
            expect(signal).toBe(request.signal);
            kept.push({
              folio: invoice.folio,
              movementId: invoice.movementId,
              text: new TextDecoder().decode(invoice.bytes),
            });
          },
        },
      },
    ),
  );

  expect(kept).toEqual([
    { folio: folio(1), movementId, text: invoiceXml(folio(1)) },
    { folio: folio(2), movementId: undefined, text: invoiceXml(folio(2), { amount: '55' }) },
  ]);
  expect(result).toMatchObject({
    status: 'applied',
    counts: { damaged: 21 },
    originalsSaved: true,
    untrusted: {
      provenance: 'possibly-imported-file',
      paths: Array.from({ length: 20 }, (_, index) => `/problems/${index}/fileName`),
    },
  });
  expect('problems' in result && result.problems).toHaveLength(20);
  expect(JSON.stringify(result)).not.toContain('.private.xml');
});

it('reports saved links if a later account batch fails', async () => {
  const fixture = invoiceVault();
  let ledger = fixture.ledger();
  const files: Record<string, string> = {};
  const content: Record<string, string> = {};

  for (let i = 0; i < 9; i++) {
    const account = i === 0 ? accountId : folio(i + 100);
    const amount = `${10 + i}`;
    const target = folio(i + 200);

    if (i > 0) {
      ledger = addAccount(ledger, account, { name: `Card ${i}`, currency: 'MXN', openingMinor: '0' });
    }

    ledger = expense(ledger, target, { account, amount: `${amount}00` });
    files[`${i}.xml`] = invoiceXml(folio(i + 1), { amount });
    content[`invoice_${i + 1}`] = target;
  }

  fixture.save(ledger);

  await writeInvoices(root, files);

  fixture.client.elicitInput.mockResolvedValueOnce({ action: 'accept', content });
  fixture.beforeInvoiceApply.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('plan_changed'));
  const result = await importMcpInvoices({ path: root }, fixture.client, terminalTestDirectory, request, {
    invoke: fixture.invoke,
  });

  expect(result).toMatchObject({ status: 'partially_applied', error: 'plan_changed', linksSaved: 8 });
  expect(fixture.write).toHaveBeenCalledOnce();
  expect(fixture.ledger().movements.filter(({ sources }) => sources?.length)).toHaveLength(8);
});
