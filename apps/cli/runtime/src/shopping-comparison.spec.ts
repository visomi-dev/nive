import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  addAccount,
  editMovement,
  emptyLedger,
  maxExpenseItems,
  postMovement,
  shoppingComparisonLineLimit,
  voidMovement,
  type CategorizedExpenseItem,
  type Ledger,
  type ShoppingExpense,
} from '@nive/finance';
import { changeHouseholdLedger, createHouseholdLedger, type HouseholdLedger } from '@nive/household';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it, vi } from 'vitest';

import { parseFinanceArgs } from './finance-cli';
import { parseHouseholdArgs } from './household-cli';
import { runHouseholdLedger } from './household-ledger';
import { formatShoppingComparison } from './shopping-comparison-copy';
import { shoppingComparisonData, type ShoppingComparisonRules } from './shopping-comparison-report';
import { newBinding, RuntimeCustody } from './vault-custody';
import * as enrollment from './vault-enrollment';
import { VaultHttp, VaultHttpError, vaultPath } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { queryPersonal } from './vault-ledger-queries';
import { personalLedgerFixture } from './vault-personal-ledger.fixture';
import { snapshot } from './vault-snapshot';
import { callVault, startVaultSocket } from './vault-socket';
import { FileVaultStorage } from './vault-storage';

const newId = () => crypto.randomUUID();
const signal = new AbortController().signal;
const owner = { id: newId(), name: 'Test owner' };
const mxn = newId();
const usd = newId();
const lineItem = (name: string, amountMinor: string, quantity = '1'): CategorizedExpenseItem => ({
  name,
  amountMinor,
  quantity,
});
const milk = lineItem('Milk', '10000');
const coffee = lineItem('Coffee', '20000');
const soap = lineItem('Soap', '20000');
const tortillas = lineItem('Tortillas', '5000');
const chocolate = lineItem('Chocolate', '5000');

function receipt(
  date: string,
  items: CategorizedExpenseItem[],
  fields: Partial<ShoppingExpense> = {},
): ShoppingExpense {
  return {
    id: newId(),
    date,
    currency: 'MXN',
    items,
    amountMinor: items.reduce((sum, item) => sum + BigInt(item.amountMinor), 0n).toString(),
    ...fields,
  };
}

const history = ['2028-01-01', '2028-01-15', '2028-01-29'].map((date) =>
  receipt(date, [milk, coffee, soap, tortillas]),
);
const current = receipt('2028-02-12', [
  lineItem('Milk', '15000'),
  lineItem('Soap', '40000', '2'),
  tortillas,
  chocolate,
]);
const giftRules = [{ name: ' CHÓCOLATE ', oneOff: true as const }];

function personal(receipts: ShoppingExpense[]): Ledger {
  const pesos = addAccount(emptyLedger(), mxn, { name: 'Test pesos', currency: 'MXN', openingMinor: '0' });
  const base = addAccount(pesos, usd, { name: 'Test dollars', currency: 'USD', openingMinor: '0' });

  return receipts.reduce((ledger, { id, date, currency, items, amountMinor, voided }) => {
    const posted = postMovement(ledger, id, {
      date,
      accountId: currency === 'MXN' ? mxn : usd,
      kind: 'expense',
      note: 'Test receipt',
      items: items?.slice(),
      amountMinor,
    });

    return voided ? voidMovement(posted, id) : posted;
  }, base);
}

function householdLedger(
  receipts: ShoppingExpense[],
  householdOwner: HouseholdLedger['members'][number] = owner,
): HouseholdLedger {
  return {
    ...createHouseholdLedger('MXN', householdOwner),
    expenses: receipts.map(({ id, date, amountMinor, items, voided, merchantId }) => ({
      id,
      date,
      amountMinor,
      items: items?.slice(),
      voided,
      merchantId,
      payerId: householdOwner.id,
      description: 'Test receipt',
    })),
  };
}

const save = vi.fn();
const approve = vi.fn();

async function readPersonal(ledger: Ledger, movementId: string, rules?: ShoppingComparisonRules) {
  const reply = await queryPersonal(ledger, { query: 'shopping-comparison', movementId, rules });

  return shoppingComparisonData.parse('data' in reply && reply.data).shoppingComparison;
}

async function readHousehold(ledger: HouseholdLedger, expenseId: string, rules?: ShoppingComparisonRules) {
  const reply = await runHouseholdLedger(
    { kind: 'household-read', read: { query: 'shopping-comparison', expenseId, rules } },
    async () => ({
      ledger,
      save,
      active: new Set([owner.id]),
      scopeId: newId(),
      tenantId: newId(),
      revision: 1,
      generation: 1,
      epoch: 1,
    }),
    signal,
    approve,
  );

  return shoppingComparisonData.parse('data' in reply && reply.data).shoppingComparison;
}

it.each([
  {
    space: 'Personal',
    read: (receipts: ShoppingExpense[], target: string, rules?: ShoppingComparisonRules) =>
      readPersonal(personal(receipts), target, rules),
    missingError: 'movement_missing',
  },
  {
    space: 'Household',
    read: (receipts: ShoppingExpense[], target: string, rules?: ShoppingComparisonRules) =>
      readHousehold(householdLedger(receipts), target, rules),
    missingError: 'household_entry_unavailable',
  },
])('compares purchases and handles missing records in $space', async ({ read, missingError }) => {
  const twoDays = [history[0], { ...history[0], id: newId() }, history[1], { ...history[2], voided: true }, current];

  await expect(read(twoDays, current.id)).resolves.toMatchObject({ status: 'insufficient-history', usualMinor: null });

  const early = { ...current, date: '2028-02-11' };

  await expect(read([...history, early], early.id)).resolves.toMatchObject({ status: 'nothing-due' });

  const receipts = [...history, current];
  const defaultReport = await read(receipts, current.id);

  expect(defaultReport).toMatchObject({
    status: 'compared',
    date: current.date,
    currency: 'MXN',
    totalMinor: '65000',
    usualMinor: '55000',
    differenceMinor: '-10000',
    comparedMinor: '45000',
    outsideComparisonMinor: '20000',
    mostChanged: [
      { name: 'Chocolate', reason: 'first', differenceMinor: '5000' },
      { name: 'Milk', reason: 'price-up', differenceMinor: '5000' },
    ],
    missing: [{ name: 'Coffee', reason: 'missing', differenceMinor: '-20000' }],
    categories: expect.arrayContaining([
      {
        category: 'dairy-eggs',
        amountMinor: '15000',
        comparedMinor: '15000',
        usualMinor: '10000',
        differenceMinor: '5000',
      },
      { category: 'drinks', amountMinor: '0', comparedMinor: '0', usualMinor: '20000', differenceMinor: '-20000' },
    ]),
  });
  const withGift = await read(receipts, current.id, giftRules);

  expect(withGift).toMatchObject({
    differenceMinor: '-15000',
    outsideComparisonMinor: '25000',
    oneOffs: [{ name: 'Chocolate', amountMinor: '5000', reason: 'one-off' }],
  });
  expect(formatShoppingComparison(withGift, 'en-US')).toContain('$150 less than usual');
  expect(formatShoppingComparison(withGift, 'es-MX')).toContain('$150 menos de lo normal');

  await expect(read(receipts, current.id, [{ name: 'Coffee', cadence: 'monthly' }])).resolves.toMatchObject({
    usualMinor: '35000',
    missing: [],
  });

  await expect(read(receipts, current.id)).resolves.toEqual(defaultReport);

  await expect(read([...history, { ...current, voided: true }], current.id)).resolves.toMatchObject({
    status: 'voided',
  });

  await expect(read([...history, { ...current, items: undefined }], current.id)).resolves.toMatchObject({
    status: 'no-items',
    unitemizedMinor: '65000',
  });

  await expect(read(receipts, newId())).rejects.toThrow(missingError);

  expect(save).not.toHaveBeenCalled();
  expect(approve).not.toHaveBeenCalled();
});

it('reads current revisions and keeps Personal currencies separate', async () => {
  const dollars = receipt(current.date, [milk], { currency: 'USD' });
  const onlyDollars = { ...history[2], currency: 'USD' as const, id: newId() };
  const ledger = personal([...history.slice(0, 2), onlyDollars, current, dollars]);

  await expect(readPersonal(ledger, current.id)).resolves.toMatchObject({
    status: 'insufficient-history',
    currency: 'MXN',
  });

  await expect(readPersonal(ledger, dollars.id)).resolves.toMatchObject({
    status: 'insufficient-history',
    currency: 'USD',
  });

  const rows = [
    ...history,
    current,
    ...history.map((record) => ({ ...record, currency: 'USD' as const, id: newId() })),
    dollars,
  ];
  let revised = personal(rows);

  revised = editMovement(revised, history[2].id, { items: [milk, soap, tortillas] });
  revised = editMovement(revised, current.id, { amountMinor: '66000' });

  await expect(readPersonal(revised, current.id)).resolves.toMatchObject({
    status: 'compared',
    totalMinor: '66000',
    usualMinor: '35000',
    missing: [],
    unitemizedMinor: '1000',
  });

  await expect(readPersonal(revised, dollars.id)).resolves.toMatchObject({ status: 'compared', usualMinor: '55000' });

  revised = postMovement(revised, onlyDollars.id, {
    accountId: mxn,
    kind: 'income',
    date: current.date,
    note: '',
    amountMinor: '100',
  });

  await expect(readPersonal(revised, onlyDollars.id)).resolves.toMatchObject({ status: 'not-purchase' });
});

it('uses the revised Household expense and recognizes a contribution', async () => {
  const initial = householdLedger([...history, current]);
  const contribution = { id: newId(), memberId: owner.id, date: current.date, amountMinor: '100' };
  const ledger = changeHouseholdLedger(initial, {
    kind: 'edit-expense',
    value: { ...initial.expenses[2], items: [milk, soap, tortillas] },
  });

  await expect(readHousehold(ledger, current.id)).resolves.toMatchObject({ usualMinor: '35000', missing: [] });

  await expect(readHousehold({ ...ledger, contributions: [contribution] }, contribution.id)).resolves.toMatchObject({
    status: 'not-purchase',
    totalMinor: '100',
  });
});

it('limits history and the number of missing rows in the reply', async () => {
  const lines = Array.from({ length: maxExpenseItems }, (_, index) => lineItem(`Item "${index}"`, '100'));
  const target = receipt(current.date, [lines[0]]);
  const prior = history.map(({ date }) => receipt(date, lines));
  const ledger = householdLedger([...prior, target]);
  const result = await readHousehold(ledger, target.id);

  expect(result.missing).toHaveLength(10);
  expect(result.moreMissing).toBe(189);
  expect(result.categories).toEqual([
    {
      category: 'uncategorized',
      amountMinor: '100',
      comparedMinor: '100',
      usualMinor: '20000',
      differenceMinor: '-19900',
    },
  ]);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(4_096);

  const dense = Array.from({ length: shoppingComparisonLineLimit / lines.length + 1 }, () =>
    receipt('2028-01-01', lines),
  );

  await expect(readHousehold(householdLedger([...dense, target]), target.id)).resolves.toMatchObject({
    status: 'limited-history',
  });

  const personalTarget = personal([target]);
  const movements = dense.map(({ id, date, items, amountMinor }): Ledger['movements'][number] => ({
    id,
    movement: { kind: 'expense', accountId: mxn, date, items: items?.slice(), amountMinor, note: 'Test receipt' },
  }));

  await expect(
    readPersonal({ ...personalTarget, movements: [...movements, ...personalTarget.movements] }, target.id),
  ).resolves.toMatchObject({ status: 'limited-history' });
}, 15_000);

it('validates CLI options and request rules before reading', async () => {
  const rules = JSON.stringify([{ name: 'Coffee', cadence: 'monthly' }]);

  expect(parseFinanceArgs(['tx', 'compare', '--id', current.id, '--rules', rules, '--json'])).toMatchObject({
    json: true,
    read: { query: 'shopping-comparison', movementId: current.id, rules: JSON.parse(rules) },
  });

  await expect(parseHouseholdArgs(['expense', 'compare', '--id', current.id, '--rules', rules])).resolves.toMatchObject(
    {
      command: {
        command: {
          kind: 'household-read',
          read: { query: 'shopping-comparison', expenseId: current.id, rules: JSON.parse(rules) },
        },
      },
    },
  );

  expect(() => parseFinanceArgs(['tx', 'compare', '--id', current.id, '--rules', '['])).toThrow('invalid_input');
  expect(() =>
    parseFinanceArgs([
      'tx',
      'compare',
      '--id',
      current.id,
      '--rules',
      '[{"name":"coffee","oneOff":true},{"name":"COFFÉE","oneOff":true}]',
    ]),
  ).toThrow('invalid_input');
});

it('reads encrypted Personal and Household fixtures through real MCP stdio and CLI processes', async () => {
  const personalSync = await personalLedgerFixture();
  const householdSync = await personalLedgerFixture({ household: true });
  const { directory } = personalSync;
  const personalHead = personalSync.head;
  const householdHead = { ...householdSync.head, ownerId: personalHead.ownerId };
  const scopeId = householdHead.key.scope.kind === 'resource' ? householdHead.key.scope.resourceId : '';
  const fixtureOwner = { ...owner, id: personalHead.ownerId };
  const receipts = [...history, current];
  const origin = personalSync.api.origin;
  const dist = resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime');
  const env = { NIVE_RUNTIME_DIR: directory, NIVE_WEB_ORIGIN: origin };
  const client = new Client(
    { name: 'purchase-comparison-test', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(dist, 'main.mjs')],
    env,
    stderr: 'pipe',
  });
  const cli = (args: string[], locale = 'C') =>
    promisify(execFile)(process.execPath, [resolve(dist, 'cli.mjs'), ...args], {
      env: { ...process.env, ...env, LC_ALL: locale },
      timeout: 7500,
    });
  let stop: (() => void) | undefined;
  let allowHousehold = true;
  const prompt = vi.fn(() => ({ action: 'decline' as const }));
  const api = {
    ...personalSync.api,
    request(path: string, requestSignal: AbortSignal, body: unknown) {
      if (path.endsWith('/participants')) {
        if (!allowHousehold) {
          throw new VaultHttpError(403, 'scope_access_denied');
        }

        return [];
      }

      const sync = path.startsWith(vaultPath(householdHead.key)) ? householdSync : personalSync;

      return sync.api.request(path, requestSignal, body);
    },
    socket() {
      const socket = new EventEmitter();

      return Object.assign(socket, {
        connected: true,
        connect: () => socket.emit('connect'),
        disconnect: () => undefined,
      });
    },
  } as unknown as VaultHttp;

  function membership(household: boolean) {
    const head = household ? householdHead : personalHead;

    return {
      head,
      records: [],
      roster: {
        key: head.key,
        epoch: 1,
        objectBackup: true as const,
        householdBlocks: false,
        phase: 'ready' as const,
        household: household ? (true as const) : undefined,
        membership: { ownerId: head.ownerId, records: [] },
        devices: [],
      },
    };
  }

  const pin = '024681';

  try {
    for (const isHousehold of [false, true]) {
      const state = membership(isHousehold);
      const storage = await FileVaultStorage.open(directory, isHousehold ? scopeId : undefined);
      const binding = newBinding(api, state.head.key);
      const custody = await RuntimeCustody.open(storage, binding, new TextEncoder().encode(pin), signal);

      try {
        await custody.device.unlock(true);

        await custody.vault.initialize(binding);

        await storage.setEnrollment({ binding, anchor: state.head.pin });

        const store = new VaultLedger(storage, custody, state, api, signal);

        await store.sync();

        await store.writeObject(
          state.head,
          isHousehold ? householdLedger(receipts, fixtureOwner) : personal(receipts),
          0,
        );
      } finally {
        custody.close();
      }
    }

    vi.spyOn(VaultHttp, 'open').mockResolvedValue(api);
    vi.spyOn(enrollment, 'finishVaultEnrollment').mockImplementation(async (_api, _custody, _saved, { household }) =>
      membership(household),
    );
    vi.spyOn(enrollment, 'refreshVaultMembership').mockImplementation(async (_api, _custody, _saved, household) =>
      membership(household),
    );
    const close = await startVaultSocket(directory, origin);

    stop = close;
    const unlock = { kind: 'unlock', pin, milliseconds: 60_000 } as const;

    await callVault(directory, { ...unlock }, signal);

    await callVault(directory, { kind: 'household', scopeId, command: { ...unlock } }, signal);

    const paths = [resolve(directory, 'vault.json'), resolve(directory, `household-${scopeId}.json`)];
    const readSnapshot = async (path: string) => {
      const data = await readFile(path, 'utf8');

      return snapshot.parse(JSON.parse(data));
    };
    const saved = await Promise.all(paths.map(readSnapshot));
    const pushes = [personalSync.requests.length, householdSync.requests.length];

    client.setRequestHandler(ElicitRequestSchema, prompt);

    await client.connect(transport);

    for (const { name, args, command } of [
      {
        name: 'nive_shopping_comparison',
        args: { movementId: current.id },
        command: ['tx', 'compare', '--id', current.id],
      },
      {
        name: 'nive_household_shopping_comparison',
        args: { scopeId, expenseId: current.id },
        command: ['household', 'expense', 'compare', '--scope', scopeId, '--id', current.id],
      },
    ]) {
      const rules = [{ name: 'Chocolate', oneOff: true }];
      const result = await client.callTool({ name, arguments: { ...args, rules } });
      const { stdout } = await cli([...command, '--rules', JSON.stringify(rules), '--json']);

      expect(result.structuredContent).toMatchObject({
        status: 'ok',
        data: { shoppingComparison: { totalMinor: '65000', usualMinor: '55000', differenceMinor: '-15000' } },
        untrusted: { paths: expect.arrayContaining(['/data/shoppingComparison/oneOffs/0/name']) },
      });
      const structured = result.structuredContent;
      const report = shoppingComparisonData.parse(
        structured && typeof structured === 'object' && 'data' in structured && structured.data,
      );

      expect(JSON.parse(stdout)).toEqual({ status: 'ok', data: report });

      await expect(cli([...command, '--rules', JSON.stringify(rules)], 'es_MX.UTF-8')).resolves.toMatchObject({
        stdout: expect.stringContaining('$150 menos de lo normal'),
      });

      await expect(
        client.callTool({ name, arguments: { ...args, rules: [{ name: 'Coffee', cadence: 'daily' }] } }),
      ).resolves.toMatchObject({ isError: true });
    }

    expect(prompt).not.toHaveBeenCalled();
    expect([personalSync.requests.length, householdSync.requests.length]).toEqual(pushes);
    const after = await Promise.all(paths.map(readSnapshot));

    expect(after).toEqual(saved);

    allowHousehold = false;

    await expect(
      client.callTool({
        name: 'nive_household_shopping_comparison',
        arguments: { scopeId, expenseId: current.id },
      }),
    ).resolves.toMatchObject({ isError: true, structuredContent: { error: 'revoked' } });
  } finally {
    try {
      await client.close();
    } finally {
      stop?.();
      vi.restoreAllMocks();

      await Promise.all([directory, householdSync.directory].map((path) => rm(path, { recursive: true, force: true })));
    }
  }
}, 35_000);
