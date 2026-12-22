import { DOMParser, onErrorStopParsing } from '@xmldom/xmldom';

import { applyChangePlan, changePlanDigest, changePlanSchema } from './change-plan';
import { sha256 } from './digest';
import { readImportCfdi } from './import-file-cfdi';
import { mapImportTable, readImportCsv } from './import-file-table';
import { applyImportReconciliation } from './import-reconciliation-apply';
import { classifyImportReconciliation, validateImportReconciliation } from './import-reconciliation';
import { importDigest } from './imports';
import { emptyLedger, ledgerSchema, renameAccount } from './ledger';

const owner = 'ZZZ010101Z90';
const invoiceId = '10000000-0000-4000-8000-000000000001';
const paymentId = '10000000-0000-4000-8000-000000000002';
const accountId = '10000000-0000-4000-8000-000000000003';

function parse(xml: string, rfc: string | null) {
  return readImportCfdi(
    xml,
    (text) => new DOMParser({ onError: onErrorStopParsing }).parseFromString(text, 'application/xml'),
    rfc,
  );
}

function cfdi(uuid: string, attributes: string, payment = '') {
  return `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" ${attributes}>
    <c:Emisor Rfc="${owner}"/><c:Receptor Rfc="QQQ010101Q90" Nombre="Synthetic Customer"/>
    <c:Complemento>
      <t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital" UUID="${uuid}"/>
      ${payment}
    </c:Complemento>
  </c:Comprobante>`;
}

it('asks for the renamed account and keeps a newly requested budget after selection', async () => {
  const statement =
    'Date,Amount,Note,Reference\n2026-10-15,-12.00,Synthetic paper,EXP-1\n2026-11-10,62.47,Synthetic Customer,OP-1';
  const pending = cfdi(
    invoiceId,
    'TipoDeComprobante="I" MetodoPago="PPD" Moneda="MXN" Total="62.47" Fecha="2026-10-12T10:41:00"',
  );
  const complement = cfdi(
    paymentId,
    'TipoDeComprobante="P"',
    `
    <p:Pagos xmlns:p="http://www.sat.gob.mx/Pagos20" Version="2.0">
      <p:Pago FechaPago="2026-11-10T16:05:00" MonedaP="MXN" Monto="62.47" NumOperacion="OP-1">
        <p:DoctoRelacionado IdDocumento="${invoiceId}" MonedaDR="MXN" ImpPagado="62.47"/>
      </p:Pago>
    </p:Pagos>`,
  );
  const account = { name: 'Synthetic checking', currency: 'MXN', openingMinor: '100000' } as const;
  const budgets = [{ month: '2026-11', category: 'Supplies', limitMinor: '10000', basisMonths: ['2026-10'] }];
  const bankRows = mapImportTable(readImportCsv(statement), {
    date: 0,
    dateFormat: 'yyyy-mm-dd',
    amount: 1,
    note: 2,
    reference: 3,
    fixedCurrency: 'MXN',
  }).map((row) => (row.kind === 'expense' ? { ...row, category: 'Supplies' } : row));
  const options = await Promise.all(
    [statement, statement, pending, complement].map(async (source, index) => {
      const digest = await sha256(source);

      return {
        position: { group: 1, row: index + 1 },
        file: { kind: 'file' as const, digest, position: { row: index < 2 ? index + 2 : 1 } },
        movementId: crypto.randomUUID(),
      };
    }),
  );
  const makeBatch = (rfc: string | null) => ({
    requestId: crypto.randomUUID(),
    groups: [{ account, budgets, rows: [...bankRows, ...parse(pending, rfc).rows, ...parse(complement, rfc).rows] }],
  });
  const before = emptyLedger();
  const initial = await classifyImportReconciliation(before, makeBatch(null), options);

  expect(initial.rows.map(({ reason }) => reason)).toEqual([
    'new',
    'new',
    'cfdi_owner_rfc_required',
    'cfdi_owner_rfc_required',
  ]);

  const first = await validateImportReconciliation(before, {
    ...initial,
    rows: initial.rows.map((row, index) => (index >= 2 ? { ...row, decision: { action: 'skip' } } : row)),
  });
  const saved = await applyImportReconciliation(before, first, [accountId]);
  const change = changePlanSchema.parse({
    requestId: crypto.randomUUID(),
    operations: [{ kind: 'set_owner_rfc', rfc: owner }],
  });
  const renamed = renameAccount(saved, accountId, 'Renamed synthetic checking');
  const changeDigest = await changePlanDigest(change);
  const { ledger } = await applyChangePlan(renamed, change, changeDigest, () => crypto.randomUUID());
  const current = ledgerSchema.parse({
    ...ledger,
    budgets: ledger.budgets.map((line) => ({ ...line, limitMinor: '15000' })),
  });
  const retry = makeBatch(current.ownerRfc ?? null);

  await expect(classifyImportReconciliation(current, retry, options)).rejects.toMatchObject({
    message: 'import_account_already_created',
    group: 1,
    accounts: ['Renamed synthetic checking'],
  });

  const newBudget = { ...budgets[0], month: '2026-12' };
  const draft = await classifyImportReconciliation(
    current,
    {
      ...retry,
      groups: [{ ...retry.groups[0], account: { id: accountId }, budgets: [newBudget] }],
    },
    options,
  );

  const initialDigest = await importDigest(first.batch);
  const retryDigest = await importDigest(retry);

  expect(retryDigest).not.toBe(initialDigest);
  expect(draft.rows.map(({ reason }) => reason)).toEqual(['replay', 'replay', 'cfdi_pending', 'cfdi_payment_exact']);

  const approved = await validateImportReconciliation(current, {
    ...draft,
    rows: draft.rows.map((row, index) => (index === 2 ? { ...row, decision: { action: 'post' } } : row)),
  });
  const after = await applyImportReconciliation(current, approved, [accountId]);

  expect(after.accounts).toEqual(current.accounts);
  expect(after.accounts).toMatchObject([{ id: accountId, openingMinor: '100000' }]);
  expect(after.budgets).toEqual([...current.budgets, expect.objectContaining(newBudget)]);
  expect(after.movements).toEqual(saved.movements);
  expect(after.pendingCfdi).toMatchObject([
    {
      uuid: invoiceId,
      accountId,
      payments: [{ uuid: paymentId, movementId: saved.movements[1].id, amountMinor: '6247' }],
    },
  ]);
});

it.each(['deferred', 'skip'] as const)(
  'retries a USD PPD invoice in a new account after a %s receipt',
  async (outcome) => {
    const usdAccountId = crypto.randomUUID();
    const usdInvoiceId = crypto.randomUUID();
    const attributes = 'TipoDeComprobante="I" MetodoPago="PPD" Moneda="MXN" Total="62.47" Fecha="2026-10-12T10:41:00"';
    const mxnXml = cfdi(invoiceId, attributes);
    const usdXml = cfdi(usdInvoiceId, attributes.replace('Moneda="MXN"', 'Moneda="USD"'));
    const [mxnInvoice] = parse(mxnXml, owner).rows;
    const [usdInvoice] = parse(usdXml, owner).rows;
    const [mxnDigest, usdDigest] = await Promise.all([sha256(mxnXml), sha256(usdXml)]);
    const mxnAccount = { name: 'Synthetic MXN', currency: 'MXN', openingMinor: '0' } as const;
    const usdAccount = { name: 'Synthetic USD', currency: 'USD', openingMinor: '0' } as const;
    const ledger = emptyLedger();
    const review = await classifyImportReconciliation(
      ledger,
      {
        requestId: crypto.randomUUID(),
        groups: [{ account: mxnAccount, rows: [mxnInvoice, usdInvoice], budgets: [] }],
      },
      [mxnDigest, usdDigest].map((digest, index) => ({
        position: { group: 1, row: index + 1 },
        file: { kind: 'file', digest, position: { row: 1 } },
      })),
    );

    expect(review.rows).toMatchObject([
      { reason: 'cfdi_pending', allowedChoices: ['post', 'skip'] },
      { reason: 'currency_mismatch', allowedChoices: ['skip'] },
    ]);

    const plan = await validateImportReconciliation(ledger, {
      ...review,
      rows: [
        { ...review.rows[0], decision: { action: 'post' } },
        { ...review.rows[1], decision: { action: 'skip' } },
      ],
    });
    const saved = await applyImportReconciliation(ledger, plan, [accountId]);
    const [receipt] = saved.imports;

    expect(receipt.rowOutcomes).toMatchObject([{ outcome: 'pending' }, { outcome: 'deferred' }]);
    expect(saved.pendingCfdi?.map(({ uuid }) => uuid)).toEqual([invoiceId]);

    const beforeRetry = ledgerSchema.parse({
      ...saved,
      imports: [
        {
          ...receipt,
          rowOutcomes: [receipt.rowOutcomes![0], { sourceIdentity: review.rows[1].sourceIdentity, outcome }],
        },
      ],
    });
    const retryBatch = {
      requestId: crypto.randomUUID(),
      groups: [{ account: usdAccount, rows: [usdInvoice], budgets: [] }],
    };
    const retryOptions = [{ ...review.rowOptions[1], position: { group: 1, row: 1 } }];

    await expect(
      classifyImportReconciliation(
        beforeRetry,
        {
          ...retryBatch,
          groups: [{ account: { ...mxnAccount, name: 'Another MXN account' }, rows: [usdInvoice], budgets: [] }],
        },
        retryOptions,
      ),
    ).rejects.toMatchObject({ message: 'import_account_already_created', accounts: [mxnAccount.name] });

    const retry = await classifyImportReconciliation(beforeRetry, retryBatch, retryOptions);

    expect(retry.rows[0]).toMatchObject({ reason: 'cfdi_pending', allowedChoices: ['post', 'skip'] });

    const approved = await validateImportReconciliation(beforeRetry, {
      ...retry,
      rows: [{ ...retry.rows[0], decision: { action: 'post' } }],
    });
    const posted = await applyImportReconciliation(beforeRetry, approved, [usdAccountId]);
    const replay = { ...retryBatch, requestId: crypto.randomUUID() };

    await expect(classifyImportReconciliation(posted, replay, retryOptions)).rejects.toMatchObject({
      message: 'import_account_already_created',
      accounts: [usdAccount.name],
    });

    await expect(
      classifyImportReconciliation(
        posted,
        { ...replay, groups: [{ account: { ...usdAccount, currency: 'EUR' }, rows: [usdInvoice], budgets: [] }] },
        retryOptions,
      ),
    ).rejects.toMatchObject({ message: 'import_account_already_created', accounts: [usdAccount.name] });

    const inSavedAccount = await classifyImportReconciliation(
      posted,
      { ...replay, groups: [{ ...retryBatch.groups[0], account: { id: usdAccountId } }] },
      retryOptions,
    );

    expect(posted.movements).toEqual([]);
    expect(posted.pendingCfdi).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ uuid: invoiceId, accountId, currency: 'MXN' }),
        expect.objectContaining({ uuid: usdInvoiceId, accountId: usdAccountId, currency: 'USD' }),
      ]),
    );
    expect(posted.imports.at(-1)?.rowOutcomes).toMatchObject([{ outcome: 'pending' }]);
    expect(inSavedAccount.rows[0].reason).toBe('replay');
  },
);
