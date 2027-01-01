import { randomUUID } from 'node:crypto';

import {
  addAccount,
  emptyLedger,
  localCalendarDate,
  postMovement,
  setBudget,
  voidMovement,
  parseLedger,
} from '@nive/finance';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { formatFinanceResult, parseFinanceArgs } from './finance-cli';
import { financeFailure } from './finance-errors';
import { runFinanceTool } from './finance-mcp';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { callVault } from './vault-socket';
import type { FileVaultStorage } from './vault-storage';

const accountId = '10000000-0000-4000-8000-000000000001';
const movementId = '10000000-0000-4000-8000-000000000002';
const requestId = '10000000-0000-4000-8000-000000000003';
const parse = (...args: string[]) => parseFinanceArgs(args, () => requestId);
const signal = new AbortController().signal;

it('routes shopping through CLI and MCP and writes one backdated expense on retry', async () => {
  const head: MembershipHead = {
    ownerId: accountId,
    key: {
      ...vaultLocalKey({ product: 'synthetic-example', tenantId: accountId, scopeId: movementId }),
      generation: 1,
    },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const custody = { binding: { key: head.key }, vault: { writer: { begin: vi.fn() } } } as unknown as RuntimeCustody;
  const vault = new VaultLedger({} as FileVaultStorage, custody, { head, records: [] }, {} as VaultHttp, signal);
  const listId = randomUUID();
  const itemId = randomUUID();
  const date = '2024-01-05';
  const today = localCalendarDate();
  let ledger = addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });

  ledger = setBudget(ledger, {
    accountId,
    month: today.slice(0, 7),
    category: 'Books',
    limitMinor: '500',
    basisMonths: [],
  });

  vi.spyOn(vault, 'readObject').mockImplementation(async () => ({ value: ledger, revision: 1 }));
  const write = vi.spyOn(vault, 'writeObject').mockImplementation(async (_head, updated) => {
    ledger = parseLedger(updated);
  });
  const invoke = vi.fn<typeof callVault>().mockImplementation(async (_directory, command) => {
    if (command.kind === 'finance-read') {
      return vault.query(command.read);
    }

    if (command.kind === 'finance-write') {
      return vault.change(head, { requestId: command.requestId, operations: [command.operation] });
    }

    throw new Error('unexpected_command');
  });
  const list = { name: 'Synthetic shopping', accountId, category: 'Books' };
  const change = { action: 'add_item', itemId, item: { name: 'Notebook', estimateMinor: '700', category: 'pantry' } };
  const purchase = { listId, itemIds: [itemId], amountMinor: '675', date, movementId };
  const query = { query: 'shopping', prefix: 'Note' } as const;
  const call = (name: string, input: unknown) => runFinanceTool(name, input, '/synthetic', signal, invoke);

  expect(parse('shopping', 'list', '--prefix', 'Note', '--json')).toEqual({ json: true, read: query });
  expect(parse('shopping', 'create', '--name', list.name, '--account', accountId, '--category', 'Books')).toMatchObject(
    {
      plan: { requestId, operations: [{ kind: 'create_shopping_list', list }] },
    },
  );
  expect(
    parse(
      'shopping',
      'edit',
      '--id',
      listId,
      '--action',
      'add-item',
      '--item',
      itemId,
      '--name',
      'Notebook',
      '--estimate-minor',
      '700',
      '--category',
      'pantry',
    ),
  ).toMatchObject({ plan: { operations: [{ kind: 'update_shopping_list', listId, change }] } });
  expect(
    parse('shopping', 'edit', '--id', listId, '--action', 'edit-item', '--item', itemId, '--category', 'automatic'),
  ).toMatchObject({
    plan: { operations: [{ change: { action: 'edit_item', itemId, item: { category: 'automatic' } } }] },
  });
  expect(
    parse(
      'shopping',
      'purchase',
      '--id',
      listId,
      '--item',
      itemId,
      '--item',
      movementId,
      '--amount-minor',
      '675',
      '--date',
      date,
      '--plan-out',
      'review.json',
    ),
  ).toMatchObject({
    planOut: 'review.json',
    plan: {
      operations: [{ kind: 'record_purchase', listId, itemIds: [itemId, movementId], amountMinor: '675', date }],
    },
  });
  expect(() => parse('shopping', 'purchase', '--id', listId, '--amount-minor', '675', '--date', date)).toThrow(
    'invalid_input',
  );

  await expect(call('nive_create_shopping_list', { requestId: randomUUID(), listId, list })).resolves.toEqual({
    status: 'applied',
    data: { results: [{ listId }] },
  });

  await expect(call('nive_update_shopping_list', { requestId: randomUUID(), listId, change })).resolves.toEqual({
    status: 'applied',
    data: { results: [{ listId }] },
  });

  const pending = await call('nive_list_shopping', { prefix: 'Note' });

  expect(pending).toMatchObject({
    status: 'ok',
    data: {
      shoppingLists: [
        {
          id: listId,
          pendingItems: [{ id: itemId, category: 'pantry', effectiveCategory: 'pantry', categoryExplicit: true }],
          estimateMinor: '700',
          estimateDifferenceMinor: '200',
        },
      ],
      suggestions: [],
    },
  });
  const pendingReply = await vault.query(query);

  expect(pending).toEqual(pendingReply);
  expect(formatFinanceResult(pendingReply, false)).toContain('Estimate over by MXN 2.00');
  expect(formatFinanceResult(pendingReply, false)).toContain('pantry (set)');
  expect(JSON.parse(formatFinanceResult(pendingReply, true))).toEqual(pendingReply);

  const receipt = { status: 'applied', data: { results: [{ movementId }] } };

  await expect(call('nive_record_purchase', { requestId, ...purchase })).resolves.toEqual(receipt);

  await expect(call('nive_record_purchase', { requestId, ...purchase })).resolves.toEqual(receipt);

  expect(write).toHaveBeenCalledTimes(3);
  expect(ledger.movements).toHaveLength(1);

  const result = await vault.query(query);

  expect(result).toMatchObject({
    status: 'ok',
    data: {
      shoppingLists: [
        {
          id: listId,
          pendingItems: [],
          estimateDifferenceMinor: '-500',
          purchases: [
            { movement: { id: movementId }, items: [{ effectiveCategory: 'pantry', categoryExplicit: true }] },
          ],
        },
      ],
      suggestions: [{ name: 'Notebook', currency: 'MXN' }],
    },
  });

  await expect(call('nive_list_shopping', { prefix: 'Note' })).resolves.toEqual(result);

  expect(formatFinanceResult(result, false)).toContain('Purchase · 2024-01-05 · MXN 6.75');
  expect(formatFinanceResult(result, false)).toContain('MXN 5.00 available');
  expect(formatFinanceResult(result, false)).not.toContain('Estimate');

  ledger = postMovement(
    ledger,
    randomUUID(),
    { accountId, kind: 'expense', date: today, amountMinor: '1500', note: '' },
    'Books',
  );
  const deficit = await vault.query(query);

  expect(deficit).toMatchObject({
    data: { shoppingLists: [{ pendingItems: [], estimateDifferenceMinor: '1000' }] },
  });
  expect(formatFinanceResult(deficit, false)).toContain('Over budget by MXN 10.00');
  expect(formatFinanceResult(deficit, false)).not.toContain('Estimate');
  expect(JSON.parse(formatFinanceResult(deficit, true))).toEqual(deficit);

  await expect(call('nive_list_shopping', { prefix: 'Note' })).resolves.toEqual(deficit);

  ledger = voidMovement(ledger, movementId);
  const projectedDeficit = await vault.query(query);

  expect(projectedDeficit).toMatchObject({
    data: { shoppingLists: [{ pendingItems: [{ id: itemId }], estimateDifferenceMinor: '1700' }] },
  });
  expect(formatFinanceResult(projectedDeficit, false)).toContain('Estimate over by MXN 17.00');
  expect(JSON.parse(formatFinanceResult(projectedDeficit, true))).toEqual(projectedDeficit);

  await expect(call('nive_list_shopping', { prefix: 'Note' })).resolves.toEqual(projectedDeficit);

  await expect(
    call('nive_update_shopping_list', {
      requestId: randomUUID(),
      listId,
      change: { action: 'add_item', item: { name: 'Bookmark' } },
    }),
  ).resolves.toMatchObject({ status: 'applied' });

  const incomplete = await vault.query(query);
  const formatted = formatFinanceResult(incomplete, false);

  expect(formatted).toContain('1 item has no estimate');
  expect(formatted).not.toMatch(/Estimated|Estimate (?:under|over)/);
  expect(incomplete).toMatchObject({
    data: { shoppingLists: [{ estimateMinor: '700', estimateDifferenceMinor: '1700' }] },
  });

  await expect(call('nive_list_shopping', { prefix: 'Note' })).resolves.toEqual(incomplete);
});

it.each([
  ['shopping_list_limit', 'The vault can hold up to 100 shopping lists, including archived lists.'],
  ['shopping_item_limit', 'A shopping list can hold up to 200 items, including purchased items.'],
])('exposes %s as a finance error', (error, message) => {
  expect(financeFailure(new Error(error))).toEqual({ error, message });
});
