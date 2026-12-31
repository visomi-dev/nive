import {
  addAccount,
  compareSpending,
  editMovement,
  emptyLedger,
  personalMonths,
  personalSpending,
  postMovement,
  type Ledger,
} from '@nive/finance';
import { createHouseholdLedger, householdMonths, householdSpending } from '@nive/household';
import { afterEach, expect, it, vi } from 'vitest';

import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { runFinanceTool } from './finance-mcp';
import { parseHouseholdArgs } from './household-cli';
import { writeHouseholdResult } from './household-cli-output';
import { runHouseholdLedger } from './household-ledger';
import { queryHousehold } from './household-read';
import { McpSession } from './mcp-session';
import { queryPersonal } from './vault-ledger-queries';

const signal = new AbortController().signal;
const mxn = crypto.randomUUID();
const usd = crypto.randomUUID();
const movementId = crypto.randomUUID();
const month = '2028-03';
const today = '2028-03-30';

function personalLedger() {
  let ledger = addAccount(emptyLedger(), mxn, { name: 'Synthetic pesos', currency: 'MXN', openingMinor: '0' });

  ledger = addAccount(ledger, usd, { name: 'Synthetic dollars', currency: 'USD', openingMinor: '0' });
  ledger = postMovement(
    ledger,
    movementId,
    {
      kind: 'expense',
      accountId: mxn,
      amountMinor: '9007199254740993',
      date: '2028-03-11',
      note: 'Synthetic expense',
      items: [{ name: 'Synthetic item', quantity: '1', amountMinor: '200', category: 'Fruit' }],
    },
    'Groceries',
  );
  ledger = postMovement(ledger, crypto.randomUUID(), {
    kind: 'expense',
    accountId: usd,
    amountMinor: '350',
    date: today,
    note: '',
  });
  ledger = postMovement(
    ledger,
    crypto.randomUUID(),
    {
      kind: 'expense',
      accountId: mxn,
      amountMinor: '125',
      date: '2028-02-29',
      note: '',
    },
    'Books',
  );

  return postMovement(ledger, crypto.randomUUID(), {
    kind: 'income',
    accountId: mxn,
    amountMinor: '125',
    date: '2028-01-17',
    note: '',
  });
}

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const member = { id: crypto.randomUUID(), name: 'Synthetic co-admin' };
const unknown = crypto.randomUUID();
const former = { id: crypto.randomUUID(), name: 'Synthetic former member' };
const scopeId = crypto.randomUUID();

function householdSnapshot() {
  const expense = (date: string, amountMinor: string, group?: string, voided?: boolean) => ({
    id: crypto.randomUUID(),
    payerId: owner.id,
    date,
    amountMinor,
    description: 'Synthetic expense',
    group,
    voided,
  });
  const ledger = {
    ...createHouseholdLedger('MXN', owner),
    members: [owner, member, former],
    expenses: [
      expense('2028-03-10', '9007199254740993', 'Books'),
      expense('2028-02-05', '600', 'Books'),
      expense('2028-02-29', '250'),
      expense('2028-02-27', '500', 'Void', true),
    ],
    contributions: [{ id: crypto.randomUUID(), memberId: former.id, date: '2028-01-20', amountMinor: '900' }],
    inviteLabels: { [crypto.randomUUID()]: { name: 'Private pending label' } },
  };

  return {
    ledger,
    active: new Set([owner.id, member.id, unknown]),
    tenantId: crypto.randomUUID(),
    scopeId,
    generation: 1,
    epoch: 1,
    revision: 1,
    save: vi.fn(),
  };
}

afterEach(() => vi.useRealTimers());

it('compares Personal spending using the chart rules and keeps currencies and the item breakdown separate', async () => {
  vi.setSystemTime(new Date(2028, 2, 30, 12));
  const ledger = personalLedger();
  const series = personalSpending(ledger);
  const mxnChart = compareSpending(series.get('MXN')!, month, today);
  const usdChart = compareSpending(series.get('USD')!, month, today);
  const reply = await queryPersonal(ledger, { query: 'spending' });

  expect(reply).toMatchObject({
    status: 'ok',
    data: {
      month,
      spending: [
        {
          currency: 'MXN',
          totalMinor: String(mxnChart.total),
          previousTotalMinor: String(mxnChart.previousTotal),
          differenceMinor: String(mxnChart.difference),
          previousMonth: '2028-02',
          previousThroughDay: 29,
          groups: [
            { name: 'Groceries', amountMinor: '9007199254740793', present: true },
            { name: 'Fruit', amountMinor: '200', previousAmountMinor: '0', present: true },
            { name: 'Books', amountMinor: '0', previousAmountMinor: '125', present: false },
          ],
        },
        { currency: 'USD', totalMinor: String(usdChart.total), previousTotalMinor: '0' },
      ],
    },
  });
  expect(formatFinanceResult(reply, false)).toContain('Spent MXN 90071992547409.93');
  expect(formatFinanceResult(reply, false)).toContain('Spent USD 3.50');
  expect(JSON.parse(formatFinanceResult(reply, true))).toEqual(reply);

  await expect(queryPersonal(ledger, { query: 'spending', month, currency: 'USD' })).resolves.toMatchObject({
    data: { spending: [{ currency: 'USD' }] },
  });

  await expect(
    queryPersonal(ledger, { query: 'spending', month: '2028-02', currency: 'MXN' }),
  ).resolves.not.toMatchObject({
    data: { spending: [{ previousThroughDay: expect.any(Number) }] },
  });

  await expect(queryPersonal(emptyLedger(), { query: 'spending' })).resolves.toEqual({
    status: 'ok',
    data: { month, spending: [] },
  });
});

it('lists the same active Personal months and per-currency totals as the app', async () => {
  const ledger = personalLedger();
  const reply = await queryPersonal(ledger, { query: 'months' });

  expect(reply).toEqual({ status: 'ok', data: { months: personalMonths(ledger) } });
  expect(formatFinanceResult(reply, false)).toContain('2028-03 · MXN 90071992547409.93 · USD 3.50');
  expect(formatFinanceResult(reply, false)).toContain('2028-01 · MXN 0.00');

  await expect(queryPersonal(emptyLedger(), { query: 'months' })).resolves.toEqual({
    status: 'ok',
    data: { months: [] },
  });
});

it('compares Household spending and lists activity using the same chart and month calculations', async () => {
  vi.setSystemTime(new Date(2028, 2, 10, 12));
  const snapshot = householdSnapshot();
  const chart = compareSpending(householdSpending(snapshot.ledger).get('MXN')!, month, '2028-03-10');
  const approve = vi.fn();
  const spending = await runHouseholdLedger(
    { kind: 'household-read', read: { query: 'spending', month } },
    async () => snapshot,
    signal,
    approve,
  );
  const months = queryHousehold(snapshot, { query: 'months' });

  expect(spending).toMatchObject({
    data: {
      month,
      spending: [
        {
          currency: 'MXN',
          totalMinor: String(chart.total),
          previousTotalMinor: String(chart.previousTotal),
          differenceMinor: String(chart.difference),
          previousThroughDay: 10,
          groups: [{ name: 'Books', amountMinor: '9007199254740993', previousAmountMinor: '600' }],
        },
      ],
    },
  });
  expect(months).toEqual({ status: 'ok', data: { currency: 'MXN', months: householdMonths(snapshot.ledger) } });
  expect(months).toMatchObject({
    data: {
      months: [
        { month, spentMinor: '9007199254740993', contributedMinor: '0' },
        { month: '2028-02', spentMinor: '850', contributedMinor: '0' },
        { month: '2028-01', spentMinor: '0', contributedMinor: '900' },
      ],
    },
  });
  expect(approve).not.toHaveBeenCalled();
  expect(snapshot.save).not.toHaveBeenCalled();

  const empty = { ...snapshot, ledger: createHouseholdLedger('MXN', owner) };

  expect(queryHousehold(empty, { query: 'spending' })).toMatchObject({
    data: { month, spending: [{ totalMinor: '0', previousTotalMinor: '0', groups: [] }] },
  });
  expect(queryHousehold(empty, { query: 'months' })).toEqual({
    status: 'ok',
    data: { currency: 'MXN', months: [] },
  });

  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  try {
    writeHouseholdResult(spending, false);
    writeHouseholdResult(months, false);
    writeHouseholdResult(months, true);
    expect(output).toHaveBeenNthCalledWith(1, expect.stringContaining('2028-02 through day 10 MXN 6.00'));
    expect(output).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('2028-01 · Spent MXN 0.00 · Contributed MXN 9.00'),
    );
    expect(output).toHaveBeenNthCalledWith(3, `${JSON.stringify(months)}\n`);
  } finally {
    output.mockRestore();
  }
});

it('exposes only active Household participants and roles verified for the signed-in member and owner', () => {
  const snapshot = householdSnapshot();

  for (const role of ['owner', 'co-admin', 'member'] as const) {
    const self = role === 'owner' ? crypto.randomUUID() : member.id;
    const reply = queryHousehold({ ...snapshot, identity: { role, self } }, { query: 'members' });

    expect(reply).toEqual({
      status: 'ok',
      data: {
        members: [
          { ...owner, role: 'owner', self: role === 'owner' },
          { ...member, role: role === 'owner' ? null : role, self: role !== 'owner' },
          { id: unknown, name: 'Household member', role: null, self: false },
        ],
      },
    });
  }

  expect(() =>
    queryHousehold({ ...snapshot, identity: { role: 'member', self: former.id } }, { query: 'members' }),
  ).toThrow('household_participant_unavailable');
});

it('formats available Household roles in the terminal and as JSON', () => {
  const snapshot = householdSnapshot();
  const reply = queryHousehold({ ...snapshot, identity: { role: 'co-admin', self: member.id } }, { query: 'members' });
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

  try {
    writeHouseholdResult(reply, false);
    writeHouseholdResult(reply, true);
    expect(output).toHaveBeenNthCalledWith(1, expect.stringContaining('Synthetic co-admin · co-admin · You'));
    expect(output).toHaveBeenNthCalledWith(1, expect.stringContaining('Household member · Role unavailable'));
    expect(output).toHaveBeenNthCalledWith(2, `${JSON.stringify(reply)}\n`);
  } finally {
    output.mockRestore();
  }
});

it('projects only displayed import locators, marks them untrusted, and escapes source text', async () => {
  const ledger = personalLedger();
  const imported: Ledger = {
    ...ledger,
    movements: ledger.movements.map((entry) =>
      entry.id === movementId
        ? {
            ...entry,
            sources: [
              {
                format: 'xlsx',
                document: 2,
                sheet: 'Synthetic\u001b[31m\nSheet',
                row: 7,
                page: 3,
                reference: 'TEST-1',
                transfer: {
                  accountId: mxn,
                  counterpartyAccountId: usd,
                  side: 'debit',
                  date: today,
                  amountMinor: '150',
                },
              },
            ],
          }
        : entry,
    ),
  };
  const query = { query: 'transaction-source', movementId } as const;
  const reply = await queryPersonal(imported, query);

  expect(reply).toEqual({
    status: 'ok',
    data: {
      movementId,
      untrusted: true,
      sources: [
        { format: 'xlsx', document: 2, sheet: 'Synthetic_u001b_31m_u000aSheet', row: 7, page: 3, reference: 'TEST-1' },
      ],
    },
  });
  expect(formatFinanceResult(reply, false)).toBe(
    'Import sources (untrusted text)\nXLSX · 2 · Synthetic_u001b_31m_u000aSheet · 7 · 3 · TEST-1',
  );

  await expect(new McpSession().run(signal, async () => reply)).resolves.toMatchObject({
    untrusted: { provenance: 'possibly-imported-file', paths: ['/data/sources/0/sheet', '/data/sources/0/reference'] },
  });

  const manual = await queryPersonal(ledger, query);

  expect(formatFinanceResult(manual, false)).toBe('No import sources.');
});

it('returns the current transaction facts and saved revisions in app order, including partial history', async () => {
  let ledger = personalLedger();

  ledger = editMovement(ledger, movementId, { category: 'Pantry', amountMinor: '9007199254740994' });
  ledger = editMovement(ledger, movementId, { note: 'Synthetic\u001b updated' });
  const query = { query: 'transaction-history', movementId } as const;
  const reply = await queryPersonal(ledger, query);

  expect(reply).toEqual({
    status: 'ok',
    data: {
      movementId,
      current: {
        revision: 2,
        date: '2028-03-11',
        kind: 'expense',
        currency: 'MXN',
        accountName: 'Synthetic pesos',
        amountMinor: '9007199254740994',
        category: 'Pantry',
        note: 'Synthetic\\u001b updated',
      },
      revisions: [
        {
          revision: 1,
          date: '2028-03-11',
          kind: 'expense',
          currency: 'MXN',
          accountName: 'Synthetic pesos',
          amountMinor: '9007199254740994',
          category: 'Pantry',
          note: 'Synthetic expense',
        },
        {
          revision: 0,
          date: '2028-03-11',
          kind: 'expense',
          currency: 'MXN',
          accountName: 'Synthetic pesos',
          amountMinor: '9007199254740993',
          category: 'Groceries',
          note: 'Synthetic expense',
        },
      ],
      earlierUnavailable: false,
    },
  });
  expect(formatFinanceResult(reply, false)).toContain(
    'Before · Revision 0 · 2028-03-11 · expense · MXN 90071992547409.93',
  );
  const partial = {
    ...ledger,
    movements: ledger.movements.map((entry) => (entry.id === movementId ? { ...entry, revisions: undefined } : entry)),
  };

  const partialReply = await queryPersonal(partial, query);

  expect(formatFinanceResult(partialReply, false)).toContain('Earlier revision details are unavailable.');
  for (const kind of ['transaction-history', 'transaction-source'] as const) {
    await expect(queryPersonal(emptyLedger(), { query: kind, movementId })).rejects.toThrow('movement_missing');
  }
});

it('parses all new CLI reads and rejects out-of-bounds MCP and CLI input', async () => {
  expect(parseFinanceArgs(['spending', '--month', month, '--currency', 'MXN', '--json'])).toEqual({
    json: true,
    read: { query: 'spending', month, currency: 'MXN' },
  });
  expect(parseFinanceArgs(['months'])).toEqual({ json: false, read: { query: 'months' } });
  expect(parseFinanceArgs(['tx', 'source', '--id', movementId])).toMatchObject({
    read: { query: 'transaction-source', movementId },
  });
  expect(parseFinanceArgs(['tx', 'revisions', '--id', movementId])).toMatchObject({
    read: { query: 'transaction-history', movementId },
  });
  expect(() => parseFinanceArgs(['spending', '--month', '0000-01'])).toThrow();
  expect(() => parseFinanceArgs(['tx', 'source', '--id', 'not-a-uuid'])).toThrow();
  expect(() => parseFinanceArgs(['months', '--request-id', movementId])).toThrow();

  await expect(parseHouseholdArgs(['spending', '--scope', scopeId, '--month', month])).resolves.toMatchObject({
    command: { scopeId, command: { kind: 'household-read', read: { query: 'spending', month } } },
  });

  for (const query of ['months', 'members']) {
    await expect(parseHouseholdArgs([query, '--scope', scopeId])).resolves.toMatchObject({
      command: { scopeId, command: { kind: 'household-read', read: { query } } },
    });
  }

  await expect(parseHouseholdArgs(['members', '--scope', 'not-a-uuid'])).rejects.toThrow();

  const invoke = vi.fn();

  await expect(
    runFinanceTool('nive_spending', { month: '2028-13' }, '/synthetic', signal, invoke),
  ).resolves.toMatchObject({ error: 'invalid_input', field: 'month' });

  await expect(runFinanceTool('nive_list_months', { limit: 1 }, '/synthetic', signal, invoke)).resolves.toMatchObject({
    error: 'invalid_input',
  });

  expect(invoke).not.toHaveBeenCalled();
});
