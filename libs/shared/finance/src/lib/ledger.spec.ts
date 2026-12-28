import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  accountProfile,
  addAccount,
  editMovement,
  emptyLedger,
  formatMoney,
  ledgerSchema,
  parseMoney,
  parseLedger,
  postMovement,
  renameAccount,
  setBudget,
  setAccountBalance,
  archiveAccount,
  LedgerUpgradeRequired,
  type AccountProfile,
  type Ledger,
  type MovementInput,
} from './ledger';
import { LedgerMovementLimit, maxLedgerMovements, remainingLedgerMovements } from './ledger-capacity';
import { accountBalances, summarize } from './ledger-queries';

const first = '8010c7b7-d62f-4471-8163-c208e75666d1';
const second = '8010c7b7-d62f-4471-8163-c208e75666d2';
const third = '8010c7b7-d62f-4471-8163-c208e75666d3';
const movementId = 'd64e561b-2dd7-4efb-b251-6afdf7c1b623';
const incomeId = 'd64e561b-2dd7-4efb-b251-6afdf7c1b624';
const transferId = 'd64e561b-2dd7-4efb-b251-6afdf7c1b625';
const opening = { name: 'Synthetic account', currency: 'MXN', openingMinor: '9007199254740993' } as const;
const movement = {
  accountId: first,
  kind: 'expense',
  amountMinor: '24',
  date: '2024-02-29',
  note: 'Synthetic record',
} satisfies MovementInput;

const payload = (input: Ledger) => JSON.parse(JSON.stringify(ledgerSchema.parse(input))) as unknown;

describe('personal ledger', () => {
  it.each([
    ['JPY', '9007199254740993', '9007199254741017'],
    ['KWD', '-24', '0'],
    ['KWD', '-25', '-1'],
  ] as const)(
    'sets today’s %s balance exactly without editing movements, budgets, or receipts',
    (currency, entered, expected) => {
      const account = addAccount(emptyLedger(), first, { ...opening, currency });
      let ledger = postMovement(account, movementId, movement, 'Books');

      ledger = postMovement(ledger, incomeId, { ...movement, kind: 'income', date: '2024-03-01' });
      ledger = setBudget(ledger, {
        accountId: first,
        month: '2024-02',
        category: 'Books',
        limitMinor: '52',
        basisMonths: [],
      });

      const saved = setAccountBalance(ledger, first, entered, movement.date);

      expect(saved.accounts[0].openingMinor).toBe(expected);
      expect(accountBalances(saved, movement.date)[0].balanceMinor).toBe(entered);
      expect(saved.movements).toBe(ledger.movements);
      expect(saved.budgets).toBe(ledger.budgets);
      expect(saved.imports).toBe(ledger.imports);
      expect(parseLedger(payload(saved))).toEqual(saved);
      expect(setAccountBalance(saved, first, entered, movement.date)).toBe(saved);
    },
  );

  it('rejects archived, missing and debt accounts and invalid balances', () => {
    const ordinary = addAccount(emptyLedger(), first, opening);
    const ledger = addAccount(ordinary, second, {
      ...opening,
      profile: { kind: 'debt', subtype: 'fixed_loan', annualRateBps: 0, paymentDay: 1, fixedPaymentMinor: '1' },
    });

    expect(() => setAccountBalance(ledger, second, '0', movement.date)).toThrow('account_debt');
    expect(() => setAccountBalance(ledger, third, '0', movement.date)).toThrow('account_missing');
    expect(() => setAccountBalance(archiveAccount(ledger, first), first, '0', movement.date)).toThrow(
      'account_archived',
    );
    expect(() => setAccountBalance(ledger, first, '1.25', movement.date)).toThrow(z.ZodError);
  });

  it('counts voided records toward the movement limit and still allows edits and retries at capacity', () => {
    const account = addAccount(emptyLedger(), first, opening);
    const movements = Array.from({ length: maxLedgerMovements - 1 }, (_, index) => ({
      id: `8010c7b7-d62f-4471-8163-${String(index).padStart(12, '0')}`,
      movement,
      voided: true,
    }));
    const almostFull = { ...account, movements };

    expect(remainingLedgerMovements(almostFull)).toBe(1);

    const full = postMovement(almostFull, movementId, movement);

    expect(remainingLedgerMovements(full)).toBe(0);
    expect(postMovement(full, movementId, movement)).toBe(full);
    expect(editMovement(full, movementId, { note: 'Synthetic edit' }).movements).toHaveLength(maxLedgerMovements);
    expect(() => postMovement(full, incomeId, movement)).toThrow(LedgerMovementLimit);

    for (const version of [2, 4]) {
      expect(ledgerSchema.safeParse({ ...full, version }).success).toBe(true);
      expect(
        ledgerSchema.safeParse({ ...full, version, movements: [...full.movements, { id: incomeId, movement }] })
          .success,
      ).toBe(false);
    }
  });

  it('keeps a strict v1 snapshot readable after a rename and upgrades it when using a v2 feature', () => {
    const digest = '1'.repeat(64);
    const finalPlanDigest = '2'.repeat(64);
    const account = addAccount(emptyLedger(), first, opening);
    const posted = postMovement(account, movementId, movement, 'Books');
    const revised = editMovement(posted, movementId, { note: 'Synthetic correction' });
    const ledger = setBudget(revised, {
      accountId: first,
      category: 'Books',
      month: '2024-01',
      limitMinor: '52',
      basisMonths: [],
    });
    const budget = { kind: 'monthly', start: '2024-01-01', end: '2024-01-31' };
    const current = {
      ...ledger,
      version: 2,
      bootstrapDigest: digest,
      history: [{ requestId: second, digest, results: [{ movementId }] }],
      carryovers: [
        {
          accountId: first,
          accountName: opening.name,
          currency: opening.currency,
          category: 'Books',
          plannedMinor: '52',
          spentMinor: '0',
          carryoverMinor: '0',
          availableMinor: '52',
          digest,
          source: budget,
          destination: { ...budget, start: '2024-02-01', end: '2024-02-29' },
        },
      ],
      imports: [
        {
          id: third,
          digest,
          finalPlanDigest,
          rowOutcomes: [
            { sourceIdentity: { kind: 'file', digest, position: { row: 1 } }, outcome: 'link', movementId },
          ],
        },
      ],
    };
    const read = parseLedger(JSON.parse(JSON.stringify(current)));

    expect(read).toEqual(current);

    const written = renameAccount(read, first, 'Renamed account');
    const reopened = parseLedger(JSON.parse(JSON.stringify(written)));

    expect(reopened).toEqual({ ...current, accounts: [{ ...current.accounts[0], name: 'Renamed account' }] });
    expect(addAccount(reopened, second, { ...opening, profile: { kind: 'savings' } }).version).toBe(2);
    expect(() => parseLedger({ ...current, version: 3 })).toThrow(LedgerUpgradeRequired);
    expect(() => parseLedger({ ...current, version: '3' })).toThrow(z.ZodError);
    expect(() => parseLedger({ ...current, version: 1 })).toThrow(LedgerUpgradeRequired);
  });

  it('keeps an ordinary rename in v2 and uses v4 for RFC data and CFDI receipt outcomes', () => {
    const ledger = addAccount(emptyLedger(), first, opening);
    const renamed = renameAccount(ledger, first, 'Renamed account');
    const digest = '1'.repeat(64);
    const deferred = {
      ...renamed,
      imports: [
        {
          id: second,
          digest,
          rowOutcomes: [
            {
              sourceIdentity: { kind: 'batch' as const, digest, position: { group: 1, row: 1 } },
              outcome: 'deferred' as const,
            },
          ],
        },
      ],
    };

    expect(payload(renamed)).toEqual({ ...renamed, version: 2 });
    expect(payload({ ...renamed, version: 4 })).toEqual({ ...renamed, version: 2 });

    for (const updated of [{ ...renamed, ownerRfc: 'ZZZ010101Z90' }, deferred]) {
      const serialized = payload(updated);

      expect(parseLedger(serialized)).toMatchObject({ ...updated, version: 4 });
    }
  });

  it('parses and formats exact amounts with currency precision', () => {
    expect(parseMoney('90071992547409.93', 'MXN')).toBe('9007199254740993');
    expect(formatMoney('-9007199254740993', 'MXN')).toBe('-90071992547409.93');
    expect(parseMoney('-0.000', 'KWD')).toBe('0');
    expect(parseMoney('0.001', 'KWD')).toBe('1');
    expect(() => parseMoney('0.1', 'JPY')).toThrow();
    expect(() => parseMoney('1e5', 'MXN')).toThrow();
  });

  it('counts income and expenses in the chosen month and excludes transfers', () => {
    let ledger = addAccount(emptyLedger(), first, opening);

    ledger = addAccount(ledger, second, { ...opening, openingMinor: '0' });
    ledger = postMovement(ledger, movementId, movement);
    ledger = postMovement(ledger, incomeId, { ...movement, kind: 'income', amountMinor: '13', date: '2024-03-01' });
    ledger = postMovement(ledger, transferId, {
      ...movement,
      kind: 'transfer',
      destinationId: second,
      amountMinor: '7',
    });

    const summary = summarize(ledger, '2024-02');

    expect(summary.accounts.map((account) => account.balanceMinor)).toEqual(['9007199254740962', '7']);
    expect(summary.totals).toEqual([{ currency: 'MXN', incomeMinor: '0', expenseMinor: '24' }]);
    expect(summarize(ledger, '2024-03').totals[0]?.incomeMinor).toBe('13');
  });

  it('rejects an invalid date, an account outside the workspace, and cross-currency transfers', () => {
    let ledger = addAccount(emptyLedger(), first, opening);

    ledger = addAccount(ledger, second, { ...opening, currency: 'USD', openingMinor: '0' });

    expect(() => postMovement(ledger, movementId, { ...movement, date: '2023-02-29' })).toThrow();
    expect(() => postMovement(ledger, movementId, { ...movement, accountId: third })).toThrow('account_missing');
    expect(() => postMovement(ledger, movementId, { ...movement, kind: 'transfer', destinationId: second })).toThrow(
      'transfer_invalid',
    );
  });

  it('only replays an operation ID when the exact normalized movement matches', () => {
    const ledger = postMovement(addAccount(emptyLedger(), first, opening), movementId, movement, 'Books');

    expect(postMovement(ledger, movementId, { ...movement, note: 'Synthetic record ' })).toBe(ledger);
    expect(postMovement(ledger, movementId, movement, ' Books ')).toBe(ledger);
    expect(() => postMovement(ledger, movementId, { ...movement, amountMinor: '25' })).toThrow('movement_conflict');
    expect(ledger.movements).toHaveLength(1);
  });
});

describe('account profile validation', () => {
  const installment = { totalMinor: '10000', months: 3, installmentMinor: '3333', firstDueMonth: '2027-01' };
  const card = {
    kind: 'debt',
    subtype: 'credit_card',
    annualRateBps: 0,
    minimumPaymentMinor: '1000',
    paymentDay: 31,
    statementCutDay: 1,
    installments: [installment],
  } satisfies AccountProfile;
  const loan = {
    kind: 'debt',
    subtype: 'fixed_loan',
    annualRateBps: 1145,
    fixedPaymentMinor: '900',
    paymentDay: 28,
    termMonths: 12,
  } satisfies AccountProfile;

  it.each([card, { ...card, minimumPaymentMinor: '0' }, loan, { kind: 'savings' }, { kind: 'investment' }])(
    'accepts each supported profile',
    (profile) => {
      expect(accountProfile.parse(profile)).toEqual(profile);
    },
  );

  it.each([
    { ...card, annualRateBps: -1 },
    { ...card, annualRateBps: 50.5 },
    { ...card, statementCutDay: 32 },
    { ...card, paymentDay: 0 },
    { ...card, minimumPaymentMinor: '-1' },
    { ...card, fixedPaymentMinor: '100' },
    { ...loan, installments: [] },
    { ...loan, termMonths: 0 },
    { kind: 'savings', goal: '123' },
    { kind: 'investment', currentValue: '40000' },
    ...[
      { firstDueMonth: '2027-13' },
      { firstDueMonth: '0000-12' },
      { months: 1 },
      { totalMinor: '6666' },
      { totalMinor: '10002' },
      { installmentMinor: 'no amount' },
    ].map((fields) => ({ ...card, installments: [{ ...installment, ...fields }] })),
  ])('rejects invalid terms, installments and additional profile fields', (profile) => {
    expect(accountProfile.safeParse(profile).success).toBe(false);
  });
});
