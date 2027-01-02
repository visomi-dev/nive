import { DOMParser, onErrorStopParsing } from '@xmldom/xmldom';
import { expect, it, vi } from 'vitest';

import { sha256 } from './digest';
import { readImportCfdi } from './import-file-cfdi';
import { classifyImportReconciliation, validateImportReconciliation } from './import-reconciliation';
import { applyImportReconciliation } from './import-reconciliation-apply';
import { addAccount, emptyLedger } from './ledger';
import type * as merchants from './merchants';
import { merchantExpenseMatch, merchantMatcher } from './merchants';
import { changePersonalMerchants } from './personal-merchants';

vi.mock('./merchants', async (load) => {
  const actual = await load<typeof merchants>();

  return { ...actual, merchantWritesEnabled: true };
});

const id = () => crypto.randomUUID();

const invoice = (uuid: string, issuer: string) => `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4"
  Version="4.0" TipoDeComprobante="I" MetodoPago="PUE" Moneda="MXN" Total="21.50" Fecha="2026-10-12T10:41:00">
  <c:Emisor Rfc="${issuer}" Nombre="Synthetic shop"/>
  <c:Receptor Rfc="ZZZ010101Z90" Nombre="Synthetic owner"/>
  <c:Complemento>
    <t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital" UUID="${uuid}"/>
  </c:Complemento>
</c:Comprobante>`;

it('retains received issuer evidence, applies unique links and keeps shared matches reviewable', async () => {
  const accountId = id();
  const merchantId = id();
  const otherId = id();
  const issuer = 'ABC010101AB1';
  const base = addAccount(emptyLedger(), accountId, { name: 'Synthetic account', currency: 'MXN', openingMinor: '0' });
  const identification = { country: 'MX', type: 'RFC', number: issuer };
  const known = changePersonalMerchants(
    base,
    {
      kind: 'add',
      value: { name: 'Synthetic shop', identifications: [identification] },
    },
    merchantId,
  );
  const shared = changePersonalMerchants(
    known,
    {
      kind: 'add',
      value: { name: 'Other synthetic shop', identifications: [identification] },
    },
    otherId,
  );
  const uuid = id();
  const xml = invoice(uuid, issuer);
  const row = readImportCfdi(
    xml,
    (text) => new DOMParser({ onError: onErrorStopParsing }).parseFromString(text, 'application/xml'),
    'ZZZ010101Z90',
  ).rows[0];
  const movementId = id();
  const digest = await sha256(xml);
  const options = [
    {
      position: { group: 1, row: 1 },
      movementId,
      file: {
        kind: 'file' as const,
        digest,
        position: { row: 1 },
      },
    },
  ];
  const batch = { requestId: id(), groups: [{ account: { id: accountId }, rows: [row], budgets: [] }] };
  const apply = async (before: typeof base, input = batch) => {
    const draft = await classifyImportReconciliation(before, input, options);
    const approved = await validateImportReconciliation(before, {
      ...draft,
      rows: draft.rows.map((entry) =>
        entry.allowedChoices.includes('post') ? { ...entry, decision: { action: 'post' } } : entry,
      ),
    });

    return applyImportReconciliation(before, approved, [accountId]);
  };

  expect(row.merchantIssuer).toEqual({ name: 'Synthetic shop', rfc: issuer });
  const linked = await apply(known);

  expect(linked.movements[0]).toMatchObject({
    movement: { merchantId },
    merchantIssuer: row.merchantIssuer,
  });

  const suggested = await apply(shared);

  expect(suggested.movements[0].movement).not.toHaveProperty('merchantId', merchantId);
  expect(merchantExpenseMatch(merchantMatcher(shared.merchants), row.note, row.merchantIssuer).suggestions).toEqual([
    { merchantId, reason: 'shared_identification' },
    { merchantId: otherId, reason: 'shared_identification' },
  ]);

  const { merchantIssuer: _missing, ...legacyRow } = row;
  const legacy = await apply(base, { ...batch, groups: [{ ...batch.groups[0], rows: [legacyRow] }] });
  const replay = await apply(legacy, { ...batch, requestId: id() });

  expect(replay.movements).toEqual(legacy.movements);
  expect(replay.merchants).toBeUndefined();
});
