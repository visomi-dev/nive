import { DOMParser, onErrorStopParsing } from '@xmldom/xmldom';

import { readImportCfdi } from './import-file-cfdi';
import { applyImportReconciliation } from './import-reconciliation-apply';
import {
  classifyImportReconciliation,
  validateImportReconciliation,
  type ImportReconciliationDecision,
} from './import-reconciliation';
import {
  addAccount,
  archiveAccount,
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
    <a:Emisor Rfc="${owner}"/><a:Receptor Rfc="${other}" Nombre="Synthetic Customer"/>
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
  action?: 'post' | 'settle' | 'skip' | ImportReconciliationDecision,
) {
  const reviewed = await draft(ledger, rows);
  const decision = typeof action === 'string' ? { action } : action;
  const plan = await validateImportReconciliation(ledger, {
    ...reviewed,
    rows: reviewed.rows.map((row, index) =>
      row.recordedOutcome
        ? row
        : {
            ...row,
            decision:
              decision ?? row.decision ?? (rows[index].cfdi?.type === 'pending' ? { action: 'post' } : undefined),
          },
    ),
  });

  return applyImportReconciliation(ledger, plan, [accountId]);
}

const empty = () =>
  addAccount(emptyLedger(), accountId, { name: 'Synthetic statement', currency: 'MXN', openingMinor: '0' });

it.each(['4.0', '3.3'])('settles PPD on the payment date for CFDI %s without creating cash', async (version) => {
  const [pending] = parse(invoice('I', 'PPD', version)).rows;
  const [paid] = parse(payment(version)).rows;
  const before = await approve(empty(), [pending]);

  expect(before.movements).toHaveLength(0);
  expect(before.version).toBe(4);
  expect(before.pendingCfdi?.[0]).toMatchObject({ uuid: invoiceId, amountMinor: '6247', payments: [] });
  expect(paid).toMatchObject({
    cfdi: { type: 'payment', allocations: [{ invoice: invoiceId, amountMinor: '6247' }] },
    kind: null,
    needsReview: false,
  });

  const settled = await approve(before, [paid]);

  expect(settled.movements).toEqual([]);
  expect(settled.pendingCfdi?.[0].payments).toEqual([
    { uuid: paymentId, row: 1, date: '2026-11-10', amountMinor: '6247' },
  ]);
  expect(settled.imports.at(-1)?.rowOutcomes).toMatchObject([{ outcome: 'settled' }]);
  const replay = await approve(settled, [paid]);
  const combined = await approve(empty(), [paid, pending]);

  expect(replay.pendingCfdi).toEqual(settled.pendingCfdi);
  expect(combined.pendingCfdi).toEqual(settled.pendingCfdi);
  expect(combined.movements).toEqual([]);
});

it('settles a pending invoice on its archived account without enabling statement posts', async () => {
  const [pending] = parse(invoice('I', 'PPD')).rows;
  const [paid] = parse(payment()).rows;
  const open = await approve(empty(), [pending]);
  const before = archiveAccount(open, accountId);
  const settled = await approve(before, [paid]);
  const [standalone] = parse(invoice()).rows;
  const statement: ImportRow = { ...standalone, cfdi: undefined, source: { format: 'csv' } };
  const plan = await draft(before, [statement]);

  expect(settled.accounts[0]).toMatchObject({ id: accountId, archived: true });
  expect(settled.pendingCfdi?.[0].payments).toMatchObject([{ amountMinor: '6247' }]);
  expect(settled.movements).toEqual([]);
  expect(plan.rows[0]).toMatchObject({ reason: 'account_unavailable', allowedChoices: ['skip'] });
});

it('lets an unmatched payment be imported again after its invoice and rejects amounts above the balance', async () => {
  const [paid] = parse(payment('4.0', '12.47')).rows;
  const [pending] = parse(invoice('I', 'PPD')).rows;
  const deferred = await approve(empty(), [paid], 'skip');

  expect(deferred.movements).toHaveLength(0);
  expect(deferred.imports[0].rowOutcomes?.[0].outcome).toBe('deferred');

  const open = await approve(deferred, [pending]);
  const partial = await approve(open, [paid]);

  expect(partial.pendingCfdi?.[0].payments[0].amountMinor).toBe('1247');
  expect(partial.movements).toEqual([]);
  const [excess] = parse(payment('4.0', '50.01', '10000000-0000-4000-8000-000000000004')).rows;

  await expect(approve(partial, [excess], 'settle')).rejects.toThrow('import_decision_invalid');
});

const matchingMovement = {
  accountId,
  kind: 'income' as const,
  amountMinor: '5000',
  date: '2026-11-10',
  note: other,
};

async function paymentReview(
  overrides: Partial<typeof matchingMovement> = {},
  second = false,
  bankReference?: string,
  operationReference: string | null = 'OP-1',
) {
  const [pending] = parse(invoice('I', 'PPD')).rows;
  const xml = payment('4.0', '50.00');
  const [paid] = parse(
    operationReference ? xml.replace('<p:Pago ', `<p:Pago NumOperacion="${operationReference}" `) : xml,
  ).rows;
  const open = await approve(empty(), [pending]);
  const movementId = crypto.randomUUID();
  let before = postMovement(open, movementId, { ...matchingMovement, ...overrides }, 'Sales');

  if (bankReference) {
    before.movements[0].sources = [{ format: 'csv', reference: bankReference }];
  }

  if (second) {
    before = postMovement(before, crypto.randomUUID(), matchingMovement);

    if (bankReference) {
      before.movements[1].sources = [{ format: 'csv', reference: bankReference }];
    }
  }

  const proposed = await draft(before, [paid]);

  return { before, movementId, paid, proposed };
}

it.each([other, ' synthetic    customer '])('auto-links an exact match for %s', async (note) => {
  const { before, movementId, paid, proposed } = await paymentReview({ note }, false, 'OP-1');

  expect(proposed.rows[0]).toMatchObject({
    reason: 'cfdi_payment_exact',
    decision: { action: 'link', targetId: movementId },
    candidateIds: [movementId],
  });
  const settled = await approve(before, [paid]);

  expect(settled.movements).toEqual(before.movements);
  expect(settled.pendingCfdi?.[0].payments).toMatchObject([{ movementId, amountMinor: '5000' }]);
  expect(settled.imports.at(-1)?.rowOutcomes).toMatchObject([{ movementId, outcome: 'link' }]);
});

it.each([
  ['OP-1', 'OP-1', true],
  ['OP-1', undefined, false],
  ['reference with spaces', undefined, false],
] as const)('matches a single payment Folio %j against bank reference %j', async (folio, reference, exact) => {
  const { before, movementId } = await paymentReview({}, false, reference);
  const [paid] = parse(
    payment('4.0', '50.00').replace('TipoDeComprobante="P"', `TipoDeComprobante="P" Folio="${folio}"`),
  ).rows;
  const proposal = await draft(before, [paid]);

  expect(proposal.rows[0]).toMatchObject({
    reason: exact ? 'cfdi_payment_exact' : 'cfdi_payment_proposals',
    decision: exact ? { action: 'link', targetId: movementId } : undefined,
  });
});

it.each([
  ['different date', { date: '2026-11-11' }, false, undefined],
  ['different amount', { amountMinor: '5100' }, false, undefined],
  ['different counterparty', { note: 'Another synthetic customer' }, false, undefined],
  ['missing counterparty', { note: '' }, false, undefined],
  ['missing bank reference', {}, false, undefined],
  ['missing payment reference', {}, false, 'OP-1', null],
  ['both references missing', {}, false, undefined, null],
  ['conflicting reference', {}, false, 'OP-2'],
  ['two exact candidates', {}, true, 'OP-1'],
  ['one exact and one near candidate', { date: '2026-11-11' }, true, 'OP-1'],
] as const)(
  'requires explicit confirmation for a proposal with %s',
  async (_label, details, second, reference, operation?: string | null) => {
    const { before, movementId, paid, proposed } = await paymentReview(details, second, reference, operation);

    expect(proposed.rows[0]).toMatchObject({
      reason: 'cfdi_payment_proposals',
      allowedChoices: ['settle', 'skip', 'link'],
      candidateIds: before.movements.map(({ id }) => id),
    });
    expect(proposed.rows[0].decision).toBeUndefined();

    const unlinked = await approve(before, [paid], 'settle');
    const linked = await approve(before, [paid], { action: 'link', targetId: movementId });

    expect(unlinked.pendingCfdi?.[0].payments[0].movementId).toBeUndefined();
    expect(linked.pendingCfdi?.[0].payments[0].movementId).toBe(movementId);
    expect(unlinked.movements).toEqual(before.movements);
    expect(linked.movements).toEqual(before.movements);
  },
);

it.each(['amount', 'date', 'account', 'note', 'void'] as const)(
  'releases the link after changing the movement %s',
  async (field) => {
    const { before, movementId, paid } = await paymentReview({}, false, 'OP-1');
    const linked = await approve(before, [paid]);
    const secondAccount = crypto.randomUUID();
    const ledger = addAccount(linked, secondAccount, { name: 'Other account', currency: 'MXN', openingMinor: '0' });
    const changes = {
      amount: { amountMinor: '2000' },
      date: { date: '2026-11-12' },
      account: { accountId: secondAccount },
      note: { note: 'Corrected note' },
    };

    const changed =
      field === 'void' ? voidMovement(ledger, movementId) : editMovement(ledger, movementId, changes[field]);
    const [excess] = parse(payment('4.0', '30.00', crypto.randomUUID())).rows;

    expect(linked.pendingCfdi?.[0].payments[0].movementId).toBe(movementId);
    expect(changed.pendingCfdi?.[0].payments[0]).toEqual({
      uuid: paymentId,
      row: 1,
      date: '2026-11-10',
      amountMinor: '5000',
    });
    expect(changed.movements).toHaveLength(1);

    await expect(approve(changed, [excess], 'settle')).rejects.toThrow('import_decision_invalid');
  },
);

it('settles without a link if the transaction is already linked to another payment', async () => {
  const { before, movementId, paid } = await paymentReview({}, false, 'OP-1');
  const [pending] = parse(invoice('I', 'PPD').replace('62.4700', '100')).rows;
  const open = await approve({ ...before, pendingCfdi: undefined, imports: [] }, [pending]);
  const second = { ...paid, source: { ...paid.source, reference: crypto.randomUUID() } };
  const reviewed = await draft(open, [paid, second]);

  expect(reviewed.rows.map(({ reason, decision }) => ({ reason, decision }))).toEqual([
    { reason: 'cfdi_payment_proposals', decision: undefined },
    { reason: 'cfdi_payment_proposals', decision: undefined },
  ]);

  await expect(
    validateImportReconciliation(open, {
      ...reviewed,
      rows: reviewed.rows.map((row) => ({ ...row, decision: { action: 'link', targetId: movementId } })),
    }),
  ).rejects.toThrow('import_target_claimed');

  const linked = await approve(open, [paid]);
  const next = await approve(linked, [second]);

  expect(next.pendingCfdi?.[0].payments.map((item) => item.movementId)).toEqual([movementId, undefined]);
  expect(next.movements).toEqual(linked.movements);
});

it('keeps the recorded invoice direction when the saved RFC is corrected', async () => {
  const { before, paid } = await paymentReview();
  const plan = changePlanSchema.parse({
    requestId: crypto.randomUUID(),
    operations: [{ kind: 'set_owner_rfc', rfc: other }],
  });
  const digest = await changePlanDigest(plan);
  const { ledger } = await applyChangePlan({ ...before, ownerRfc: owner }, plan, digest, () => crypto.randomUUID());
  const corrected = parse(payment('4.0', '50.00'), ledger.ownerRfc).rows[0];
  const reviewed = await draft(ledger, [corrected]);
  const settled = await approve(ledger, [corrected], 'settle');

  expect(corrected.cfdi).toMatchObject({ counterparty: { rfc: owner } });
  expect(reviewed.rows[0].paymentKind).toBe('income');
  expect(settled.pendingCfdi?.[0]).toMatchObject({ kind: 'income', payments: [{ amountMinor: paid.amountMinor }] });
  expect(settled.movements).toEqual(before.movements);
});

it('rejects combined payments above the balance or with a skipped invoice at review time', async () => {
  const [pending] = parse(invoice('I', 'PPD').replace('62.4700', '100')).rows;
  const [first] = parse(payment('4.0', '60')).rows;
  const [second] = parse(payment('4.0', '60', crypto.randomUUID())).rows;
  const ledger = empty();
  const proposed = await draft(ledger, [first, second, pending]);
  const selected = proposed.rows.map((row, index) => ({
    ...row,
    decision: { action: index === 2 ? 'post' : 'settle' },
  }));

  expect(proposed.rows.map(({ allowedChoices }) => allowedChoices[0])).toEqual(['settle', 'settle', 'post']);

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
  const choices = targetId ? ['settle', 'skip', 'link'] : ['settle', 'skip'];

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

  await expect(validateImportReconciliation(before, reviewed)).rejects.toThrow('import_decision_invalid');

  const decision = targetId ? { action: 'link', targetId } : { action: 'settle' };

  reviewed.rows[0] = { ...reviewed.rows[0], decision };

  if (cash === 'batch') {
    await expect(
      validateImportReconciliation(before, {
        ...reviewed,
        rows: [reviewed.rows[0], { ...reviewed.rows[1], decision: { action: 'skip' } }],
      }),
    ).rejects.toThrow('match_invalid');
  }

  const approved = await validateImportReconciliation(before, reviewed);
  const settled = await applyImportReconciliation(before, approved, [accountId]);

  expect(settled.movements).toHaveLength(targetId ? 1 : 0);
  expect(settled.pendingCfdi?.flatMap(({ payments }) => payments.map(({ amountMinor }) => amountMinor))).toEqual([
    '3000',
    '2000',
  ]);
  expect(settled.pendingCfdi?.flatMap(({ payments }) => payments.map(({ movementId }) => movementId))).toEqual([
    targetId,
    targetId,
  ]);

  if (!targetId) {
    return;
  }

  const changed = editMovement(settled, targetId, { date: '2026-11-11' });

  expect(changed.pendingCfdi?.flatMap(({ payments }) => payments.map(({ movementId }) => movementId))).toEqual([
    undefined,
    undefined,
  ]);
});

it('keeps separate Pago entries distinct within one complement', async () => {
  const [pending] = parse(invoice('I', 'PPD')).rows;
  const document = payment('4.0', '20.00');
  const secondPago = document.match(/<p:Pago .*?<\/p:Pago>/s)![0].replaceAll('20.00', '30.00');
  const { rows } = parse(document.replace('</p:Pagos>', `${secondPago}</p:Pagos>`));
  const settled = await approve(empty(), [pending, ...rows]);

  expect(settled.movements).toEqual([]);
  expect(settled.pendingCfdi?.[0].payments.map(({ amountMinor }) => amountMinor)).toEqual(['2000', '3000']);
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

  await expect(approve(ledger, [paid], 'settle')).rejects.toThrow('import_decision_invalid');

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
  const next = await approve(ledger, parse(xml, ledger.ownerRfc).rows, 'post');

  expect(next.imports.at(-1)?.rowOutcomes).toMatchObject([{ outcome: method === 'PPD' ? 'pending' : 'post' }]);
});
