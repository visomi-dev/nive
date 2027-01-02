import {
  accountAmounts,
  addAccount,
  applyImportReconciliation,
  classifyImportReconciliation,
  emptyLedger,
  personalLedgerObjectId,
  validateImportReconciliation,
  type ImportBatch,
} from '@nive/finance';
import type { DataEnvelope, WrappingContext } from '@visomi-stack/shared-db';
import { WebCryptoCipher, type DeviceCustody } from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';

import { startingBalanceChanges } from './kept-balance-import';
import { reviewKeptLedgerReplay } from './kept-ledger-changes';
import { LedgerCopyStorage } from './kept-ledger-copy';
import { vaultLocalKey } from './vault-contracts';

async function keptPayment() {
  const funding = crypto.randomUUID();
  const debt = crypto.randomUUID();
  const balanceDate = '2026-03-18';
  const base = addAccount(
    addAccount(emptyLedger(), funding, { name: 'Synthetic checking', currency: 'MXN', openingMinor: '420000' }),
    debt,
    {
      name: 'Synthetic card',
      currency: 'MXN',
      openingMinor: '-185000',
      profile: {
        kind: 'debt',
        subtype: 'credit_card',
        annualRateBps: 0,
        paymentDay: 15,
        statementCutDay: 20,
        minimumPaymentMinor: '100',
      },
    },
  );
  const batch: ImportBatch = {
    requestId: crypto.randomUUID(),
    paymentsInCurrentBalance: true,
    groups: [
      {
        account: { id: funding },
        budgets: [],
        rows: [
          {
            source: { format: 'csv' },
            kind: 'transfer',
            currency: 'MXN',
            date: '2020-03-18',
            amountMinor: '7250',
            note: 'Synthetic card payment',
            category: null,
            needsReview: false,
            transfer: { side: 'debit', counterpartyAccountId: debt },
          },
        ],
      },
    ],
  };
  const classified = await classifyImportReconciliation(base, batch, [
    { position: { group: 1, row: 1 }, movementId: crypto.randomUUID() },
  ]);
  const plan = await validateImportReconciliation(base, classified);
  const accountIds = [funding];
  const proposal = await applyImportReconciliation(base, plan, accountIds, undefined, balanceDate);

  return { id: crypto.randomUUID(), base, proposal, balanceImport: { plan, accountIds, balanceDate } };
}

it('restores the kept import from an encrypted copy and reviews adjusted starting balances against the current ledger', async () => {
  const copy = await keptPayment();
  const { base, balanceImport } = copy;
  const objectId = personalLedgerObjectId;
  const binding: WrappingContext = {
    key: {
      ...vaultLocalKey({ product: 'nive', tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() }),
      generation: 1,
    },
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: 'https://synthetic.example.test',
    method: 'passkey-prf',
    methodId: 'AQ',
    use: 'personal',
  };
  const context = {
    key: binding.key,
    target: binding.key.scope,
    objectId,
    schemaVersion: 1,
    revision: 1,
    kind: 'record' as const,
    previousCheckpoint: null,
  };
  const cipher = new WebCryptoCipher(crypto);
  const key = await cipher.importDataKey(crypto.getRandomValues(new Uint8Array(32)));
  const custody = {
    encryptLocalDraft: (_id: string, value: Uint8Array) => cipher.seal(key, context, value),
    decryptLocalDraft: (_id: string, value: DataEnvelope) => cipher.open(key, context, value),
  } satisfies Pick<DeviceCustody, 'encryptLocalDraft' | 'decryptLocalDraft'>;
  let envelope: Awaited<ReturnType<IndexedDbReplicaStorage['localDraft']>>;
  const fakeStorage = {
    localDraft: async () => envelope,
    enqueue: vi.fn<IndexedDbReplicaStorage['enqueue']>(),
    saveLocalDraft: vi.fn<IndexedDbReplicaStorage['saveLocalDraft']>(async (_key, _expected, next, authorize) => {
      authorize();
      envelope = next;
    }),
  };

  const access = {
    storage: fakeStorage,
    binding,
    custody,
    id: 'synthetic-replica',
    view: { crypto },
  };

  await new LedgerCopyStorage(access, objectId, () => undefined).save(copy, true);

  expect(envelope).toBeDefined();
  expect(JSON.stringify(envelope)).not.toContain('Synthetic card payment');

  const reopened = await new LedgerCopyStorage(access, objectId, () => undefined).read(copy.id);

  expect(reopened).toEqual(copy);

  const latest = {
    ...base,
    accounts: base.accounts.map((account, index) => (index === 1 ? { ...account, openingMinor: '-200000' } : account)),
  };
  const review = await reviewKeptLedgerReplay(reopened!, latest);

  expect(review.rows).toMatchObject([{ kind: 'add', proposed: { label: 'Synthetic card payment' } }]);
  expect(review.rows[0].issue).toBeUndefined();
  expect(review.next).toBeDefined();

  const applied = review.next as typeof latest;

  expect(startingBalanceChanges(latest, applied, balanceImport)).toMatchObject([
    { before: '420000', after: '427250' },
    { before: '-200000', after: '-207250' },
  ]);

  expect(accountAmounts(applied, balanceImport.balanceDate)).toEqual(accountAmounts(latest, balanceImport.balanceDate));
  expect(applied.movements).toHaveLength(1);

  const again = await reviewKeptLedgerReplay(reopened!, applied);

  expect(again.next).toBe(applied);
  expect(again.rows).toEqual([]);

  const competingImport = {
    ...applied,
    imports: applied.imports.filter(({ id }) => id !== balanceImport.plan.batch.requestId),
  };

  const competing = await reviewKeptLedgerReplay(reopened!, competingImport);

  expect(competing.next).toBeUndefined();
});
