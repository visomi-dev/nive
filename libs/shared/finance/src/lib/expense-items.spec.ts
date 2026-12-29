import { DOMParser, onErrorStopParsing } from '@xmldom/xmldom';

import { budgetsForPeriod } from './budgets';
import { budgetPeriodContaining } from './budget-period';
import { expenseCategoryAmounts, notItemizedMinor } from './expense-items';
import { applyImportReconciliation } from './import-reconciliation-apply';
import { classifyImportReconciliation, validateImportReconciliation } from './import-reconciliation';
import { readImportCfdi } from './import-file-cfdi';
import { addAccount, editMovement, emptyLedger, parseLedger, postMovement, setBudget, voidMovement } from './ledger';
import { categorySpending, personalItemHistory } from './ledger-queries';
import { joinPersonalLedger, splitPersonalLedger } from './personal-ledger-codec';
import { shoppingSuggestions } from './shopping';

const accountId = crypto.randomUUID();
const date = '2026-12-09';
const note = 'Synthetic receipt';
const seller = 'ZZZ010101Z90';
const owner = 'QQQ010101Q90';
const account = { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' } as const;
const invoiceId = crypto.randomUUID();
const initial = () => addAccount(emptyLedger(), accountId, account);
const items = [
  { name: 'Jabón', quantity: '2', amountMinor: '501', category: 'Cleaning' },
  { name: 'Frijol', quantity: '1.25', amountMinor: '500', unitPriceMinor: '400' },
];
const expense = { kind: 'expense' as const, date, note, accountId, amountMinor: '1100', items };

it('counts each minor unit once, including the unitemized part, and preserves edits and voids', () => {
  const id = crypto.randomUUID();
  const ledger = postMovement(initial(), id, expense, 'Food');

  expect(notItemizedMinor(expense)).toBe(99n);
  expect([...expenseCategoryAmounts(expense, 'Food')]).toEqual([
    ['Food', 599n],
    ['Cleaning', 501n],
  ]);
  expect(categorySpending(ledger, accountId, 'Food', ['2026-12'])).toBe('599');

  const budget = setBudget(ledger, {
    accountId,
    category: 'Cleaning',
    month: '2026-12',
    limitMinor: '1000',
    basisMonths: [],
  });
  const rows = budgetsForPeriod(budget, budgetPeriodContaining('monthly', date), date);

  expect(rows).toEqual([expect.objectContaining({ category: 'Cleaning', spentMinor: '501' })]);
  expect(() => postMovement(initial(), id, { ...expense, amountMinor: '1000' })).toThrow('expense_items_total');
  expect(() => editMovement(ledger, id, { amountMinor: '1000' })).toThrow('expense_items_total');
  expect(() => postMovement(initial(), id, { ...expense, kind: 'income' })).toThrow();
  const income = postMovement(initial(), id, { kind: 'income', date, note, accountId, amountMinor: '100' });

  expect(() => editMovement(income, id, { items })).toThrow('expense_items_kind');

  const changed = editMovement(ledger, id, { items: null });
  const voided = voidMovement(ledger, id);

  expect(changed.movements[0].movement).toMatchObject({ items: [] });
  expect(changed.movements[0].revisions?.[0].movement).toMatchObject({ items });
  expect(voided.movements[0].movement).toMatchObject({ items });
  expect(categorySpending(voided, accountId, 'Cleaning', ['2026-12'])).toBe('0');
});

it('looks up real prices by exact normalized name, ignoring voids, partial name matches and old purchases', () => {
  const ledger = postMovement(initial(), crypto.randomUUID(), expense);
  const second = postMovement(ledger, crypto.randomUUID(), { ...expense, date: '2026-12-10' });
  const newest = crypto.randomUUID();
  const voided = voidMovement(postMovement(second, newest, { ...expense, date: '2026-12-11' }), newest);
  const history = (name: string) => personalItemHistory(voided, name, '2026-10-01', '2026-12-15');

  expect(history('  JABON  ')).toEqual([{ currency: 'MXN', date: '2026-12-10', amountMinor: '501', purchases: 2 }]);
  expect(history('Jab')).toEqual([]);
  expect(history('frijol')).toEqual([
    { currency: 'MXN', date: '2026-12-10', amountMinor: '500', unitPriceMinor: '400', purchases: 2 },
  ]);
  expect(personalItemHistory(ledger, 'Jabón', '2027-01-01', '2027-01-31')).toEqual([]);
  expect(shoppingSuggestions(voided, 'fri')).toEqual([{ currency: 'MXN', name: 'Frijol', estimateMinor: '400' }]);
});

it('round-trips old movement bytes and indexed ledgers with items', () => {
  const legacy = JSON.stringify(
    postMovement(initial(), crypto.randomUUID(), {
      accountId,
      amountMinor: '1100',
      date,
      note,
      kind: 'expense',
    }),
  );
  const opened = parseLedger(JSON.parse(legacy));

  expect(JSON.stringify(opened)).toBe(legacy);
  const ledger = postMovement(opened, crypto.randomUUID(), expense);
  const layout = splitPersonalLedger(ledger, () => crypto.randomUUID());

  expect(joinPersonalLedger(layout.index, layout.blocks)).toEqual(ledger);
});

const transfer = (amount: string, tax = '002', rate = '0.160000') =>
  `<c:Traslado Impuesto="${tax}" TipoFactor="Tasa" TasaOCuota="${rate}" Importe="${amount}"/>`;
const exempt = '<c:Traslado Impuesto="002" TipoFactor="Exento"/>';
const withheld = (amount: string) => `<c:Retencion Impuesto="001" Importe="${amount}"/>`;
const concept = (name: string, amount: string, quantity = '1', discount = '0', { tax = '', withholding = '' } = {}) =>
  `<c:Concepto Descripcion="${name}" Importe="${amount}" Cantidad="${quantity}" Descuento="${discount}">
    <c:Impuestos><c:Traslados>${tax}</c:Traslados><c:Retenciones>${withholding}</c:Retenciones></c:Impuestos>
  </c:Concepto>`;

function row(concepts: string, total: string, version = '4.0') {
  const xml = `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/${version[0]}" Version="${version}"
    TipoDeComprobante="I" MetodoPago="PUE" Moneda="MXN" Total="${total}" Fecha="${date}T12:00:00">
    <c:Emisor Rfc="${seller}"/><c:Receptor Rfc="${owner}"/>
    <c:Conceptos>${concepts}</c:Conceptos>
    <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital" UUID="${invoiceId}"/></c:Complemento>
  </c:Comprobante>`;

  return readImportCfdi(
    xml,
    (input) => new DOMParser({ onError: onErrorStopParsing }).parseFromString(input, 'application/xml'),
    owner,
  ).rows[0];
}

it.each(['3.3', '4.0'])('reads CFDI %s net concept amounts with VAT, IEPS and withholding', (version) => {
  const invoice = row(
    [
      concept('Descuento', '100.000000', '2.000000', '10', {
        tax: transfer('14.4') + transfer('7.20', '003', '0.080000'),
        withholding: withheld('1.60'),
      }),
      concept('Tasa 8', '100', '1', '0', { tax: transfer('8', '002', '0.080000') }),
      concept('Tasa cero', '10', '1', '0', { tax: transfer('0', '002', '0.000000') }),
      concept('Exento', '12', '1', '0', { tax: exempt }),
    ].join(''),
    '240',
    version,
  );

  expect(invoice.items?.map(({ amountMinor }) => amountMinor)).toEqual(['11000', '10800', '1000', '1200']);
  expect(invoice.items?.[0]).toEqual({
    name: 'Descuento',
    quantity: '2',
    amountMinor: '11000',
    unitPriceMinor: '5500',
  });
  expect(invoice.note).toBe('Descuento');
});

it('reconciles rounding on the largest line and flags omitted breakdowns', () => {
  const concepts = concept('First', '1.005') + concept('Largest', '2.005');

  expect(row(concepts, '3.01').items?.map(({ amountMinor }) => amountMinor)).toEqual(['101', '200']);
  expect(row(concepts, '4.00').items?.map(({ amountMinor }) => amountMinor)).toEqual(['101', '200']);
  expect(row(concepts, '2.99')).toMatchObject({ itemizationIssue: 'items_total', needsReview: false });
  expect(row(concept('Exact', '3.00'), '2.99').itemizationIssue).toBe('items_total');
  expect(row(concept('Exact', '3.00'), '3.01').items?.[0].amountMinor).toBe('300');

  const tinyItems = row(concept('Tiny', '0.006').repeat(100), '1.00').items;

  expect(tinyItems?.reduce((sum, item) => sum + BigInt(item.amountMinor), 0n)).toBe(60n);
  expect(
    row(concept('Tiny', '0.006').repeat(100), '0.60').items?.reduce((sum, item) => sum + BigInt(item.amountMinor), 0n),
  ).toBe(60n);
  expect(row(concept('Fractional', '2.00', '1.000001'), '2.00')).toMatchObject({ itemizationIssue: 'invalid_items' });
  expect(row(concept('Test', '1.00').repeat(201), '201.00')).toMatchObject({ itemizationIssue: 'too_many_items' });
  expect(row(concept('X'.repeat(80), '1.00'), '1.00').items?.[0].name).toHaveLength(60);
});

it('uses reviewed re-import to enrich one recorded invoice and preserves a person’s corrections', async () => {
  const input = row(concept('Frijol', '2.00'), '3.00');
  const { items: _items, ...oldInput } = input;
  const position = { group: 1, row: 1 };
  const option = { position, file: { kind: 'file' as const, digest: 'a'.repeat(64), position: { row: 1 } } };
  const batch = (invoice: typeof input) => ({
    requestId: crypto.randomUUID(),
    groups: [{ account: { id: accountId }, budgets: [], rows: [invoice] }],
  });
  const id = crypto.randomUUID();
  const original = initial();
  const classified = await classifyImportReconciliation(original, batch(oldInput), [{ ...option, movementId: id }]);

  classified.rows[0].decision = { action: 'post' };
  const firstApproval = await validateImportReconciliation(original, classified);
  const old = await applyImportReconciliation(original, firstApproval, [accountId]);
  const proposal = await classifyImportReconciliation(old, batch(input), [option]);

  expect(proposal.rows[0]).toMatchObject({
    reason: 'cfdi_items_available',
    allowedChoices: ['link', 'skip'],
    candidateIds: [id],
  });
  proposal.rows[0].decision = { action: 'link', targetId: id };
  const approved = await validateImportReconciliation(old, proposal);
  const updated = await applyImportReconciliation(old, approved, [accountId]);

  expect(updated.movements).toHaveLength(1);
  expect(updated.movements[0].movement).toMatchObject({ amountMinor: '300', items: input.items });
  const corrected = editMovement(updated, id, { items: null });

  await expect(validateImportReconciliation(corrected, proposal)).rejects.toThrow();

  const replay = await classifyImportReconciliation(corrected, batch(input), [option]);

  expect(replay.rows[0]).toMatchObject({
    reason: 'replay',
  });
});
