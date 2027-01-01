import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { addAccount } from '@nive/finance';

import { movementId, request } from './finance-import.fixture';
import { selectInvoiceLinks } from './invoice-batch-review';
import { reviewInvoiceBatch, saveInvoiceBatch } from './invoice-batch-save';
import { expense, folio, invoiceVault, invoiceXml, writeInvoices } from './invoice-batch.fixture';

let root: string;

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-invoice-save-'));

  root = directory;
});

afterEach(async () => {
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
  const pending = {
    ...first,
    vault: {
      ...first.vault,
      invoke: async (...args: Parameters<typeof fixture.invoke>) => {
        if (args[1].kind === 'apply-plan') {
          await saveInvoiceBatch(second, competing);
        }

        return fixture.invoke(...args);
      },
    },
  };

  await expect(saveInvoiceBatch(pending, links)).rejects.toThrow('plan_changed');

  expect(fixture.write).toHaveBeenCalledOnce();
  expect(fixture.ledger().movements.find(({ id }) => id === otherExpense)?.sources).toEqual([
    { format: 'cfdi', reference: folio(10), row: 1 },
  ]);
});
