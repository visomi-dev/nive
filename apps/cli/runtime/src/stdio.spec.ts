import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { bootstrapDigest, bootstrapPlanSchema, changePlanDigest, type ChangePlan } from '@nive/finance';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it, vi } from 'vitest';

import { VaultAgent } from './vault-agent';
import { vaultCommand } from './vault-protocol';
import { startVaultSocket } from './vault-socket';

it('passes the vault balance preview through the socket for MCP approval', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-mcp-balance-'));
  const accountId = '10000000-0000-4000-8000-000000000001';
  const requestId = '10000000-0000-4000-8000-000000000002';
  const reviewDigest = 'a'.repeat(64);
  const financeReview = ['Set current balance for "Synthetic cash" on 2026-12-20: 550 → -100 MXN minor units'];
  const arguments_ = { accountId, requestId, balanceMinor: '-100' };
  const invoke = vi
    .spyOn(VaultAgent.prototype, 'invoke')
    .mockImplementation(async (command, _, __, signal, options) => {
      expect(command).toEqual({
        kind: 'apply-plan',
        plan: { requestId, operations: [{ kind: 'set_account_balance', accountId, balanceMinor: '-100' }] },
      });

      await expect(options?.approve?.(reviewDigest, signal, undefined, financeReview)).resolves.toBe(reviewDigest);

      return { status: 'applied', data: { results: [{ accountId }] } };
    });
  const stop = await startVaultSocket(directory, 'https://nive.example.test');
  const client = new Client(
    { name: 'nive-balance-test', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory },
    stderr: 'pipe',
  });
  const elicit = vi.fn(({ params }: { params: { message: string } }) => {
    expect(params.message).toContain(reviewDigest);
    expect(params.message).toContain(financeReview[0]);

    return { action: 'accept' as const };
  });

  client.setRequestHandler(ElicitRequestSchema, elicit);

  try {
    await client.connect(transport);

    await expect(client.callTool({ name: 'nive_set_account_balance', arguments: arguments_ })).resolves.toMatchObject({
      structuredContent: { status: 'applied', data: { results: [{ accountId }] } },
    });

    expect(elicit).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledOnce();
  } finally {
    invoke.mockRestore();
    stop();

    await client.close();

    await rm(directory, { recursive: true, force: true });
  }
});

it('serves signed-vault tools and MCP App resources over official stdio', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-mcp-'));
  const client = new Client({ name: 'nive-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory },
    stderr: 'pipe',
  });

  try {
    await client.connect(transport);

    const available = await client.listTools();

    expect(available.tools.map((tool) => tool.name).sort()).toEqual([
      'nive_add_account',
      'nive_add_goal',
      'nive_add_transaction',
      'nive_apply_plan',
      'nive_archive_account',
      'nive_bootstrap',
      'nive_categorize_transaction',
      'nive_create_shopping_list',
      'nive_daily_summary',
      'nive_edit_transaction',
      'nive_household_account_add',
      'nive_household_account_archive',
      'nive_household_account_edit',
      'nive_household_accounts',
      'nive_household_apply',
      'nive_household_contribution_add',
      'nive_household_contribution_edit',
      'nive_household_contribution_void',
      'nive_household_expense_add',
      'nive_household_expense_edit',
      'nive_household_expense_void',
      'nive_household_item_history',
      'nive_household_members',
      'nive_household_month',
      'nive_household_months',
      'nive_household_purchase_archive',
      'nive_household_purchase_create',
      'nive_household_purchase_delete',
      'nive_household_purchase_edit',
      'nive_household_purchase_item_add',
      'nive_household_purchase_item_edit',
      'nive_household_purchase_item_remove',
      'nive_household_purchase_item_tick',
      'nive_household_purchase_item_untick',
      'nive_household_purchase_plan',
      'nive_household_purchase_record',
      'nive_household_purchase_repeat',
      'nive_household_purchase_restore',
      'nive_household_recurring_add',
      'nive_household_recurring_due',
      'nive_household_recurring_edit',
      'nive_household_recurring_list',
      'nive_household_recurring_pause',
      'nive_household_recurring_record',
      'nive_household_recurring_resume',
      'nive_household_spending',
      'nive_household_status',
      'nive_household_to_pay',
      'nive_household_transfer_add',
      'nive_household_transfer_edit',
      'nive_household_transfer_void',
      'nive_import_file',
      'nive_item_history',
      'nive_list_accounts',
      'nive_list_budgets',
      'nive_list_debts',
      'nive_list_goals',
      'nive_list_months',
      'nive_list_shopping',
      'nive_list_transactions',
      'nive_mark_household_withdrawal',
      'nive_prepare_import',
      'nive_preview_file',
      'nive_propose_carryovers',
      'nive_propose_debt_plan',
      'nive_propose_debt_plan_cancellation',
      'nive_propose_goal_contributions',
      'nive_record_purchase',
      'nive_record_valuation',
      'nive_rename_account',
      'nive_set_account_balance',
      'nive_set_account_profile',
      'nive_set_budget',
      'nive_set_owner_rfc',
      'nive_share_household_expenses',
      'nive_spending',
      'nive_summary',
      'nive_to_pay',
      'nive_transaction_history',
      'nive_transaction_source',
      'nive_update_shopping_list',
      'nive_void_transaction',
    ]);

    for (const name of [
      'nive_household_members',
      'nive_household_months',
      'nive_household_spending',
      'nive_list_months',
      'nive_spending',
      'nive_transaction_history',
      'nive_transaction_source',
    ]) {
      expect(available.tools.find((tool) => tool.name === name)).toMatchObject({
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: { additionalProperties: false },
      });
    }

    const linkedApps = {
      nive_summary: 'ui://nive/monthly-summary',
      nive_prepare_import: 'ui://nive/import-review',
      nive_household_status: 'ui://nive/household-status',
    };

    expect(
      Object.fromEntries(available.tools.filter((tool) => tool._meta).map((tool) => [tool.name, tool._meta])),
    ).toEqual(
      Object.fromEntries(Object.entries(linkedApps).map(([tool, uri]) => [tool, { ui: { resourceUri: uri } }])),
    );

    expect(client.getServerCapabilities()).toHaveProperty('resources');
    const { resources } = await client.listResources();

    expect(resources.map(({ uri }) => uri).sort()).toEqual(Object.values(linkedApps).sort());

    for (const { uri } of resources) {
      await expect(client.readResource({ uri })).resolves.toEqual({
        contents: [
          {
            uri,
            mimeType: 'text/html;profile=mcp-app',
            _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } } },
            text: expect.stringContaining('ui/notifications/tool-result'),
          },
        ],
      });
    }

    for (const { name, args, result } of [
      {
        name: 'nive_prepare_import',
        args: { groups: [] },
        result: { error: 'invalid_input', field: 'requestId', message: 'Invalid input for requestId.' },
      },
      { name: 'nive_approve_import', args: {}, result: { error: 'invalid' } },
      {
        name: 'nive_summary',
        args: {},
        result: { error: 'login_required', message: 'Signed out. Run nive login.' },
      },
      { name: 'nive_household_status', args: {}, result: { status: 'not_enrolled' } },
    ]) {
      await expect(client.callTool({ name, arguments: args })).resolves.toEqual({
        isError: 'error' in result,
        structuredContent: result,
        content: [{ type: 'text', text: JSON.stringify(result) }],
      });
    }

    await expect(client.callTool({ name: 'nive_household_month' })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: 'not_enrolled' },
    });

    const toPay = available.tools.find(({ name }) => name === 'nive_household_to_pay');

    expect(toPay?.annotations?.readOnlyHint).toBe(true);

    await expect(
      client.callTool({ name: 'nive_household_to_pay', arguments: { date: '2026-02-30' } }),
    ).resolves.toMatchObject({ isError: true, structuredContent: { error: 'invalid_input' } });

    await expect(
      client.callTool({
        name: 'nive_household_expense_void',
        arguments: { id: crypto.randomUUID(), approved: true },
      }),
    ).resolves.toMatchObject({ isError: true, structuredContent: { error: 'invalid_input' } });
  } finally {
    await client.close();

    await rm(directory, { recursive: true, force: true });
  }
});

const householdApprovalCases = ['void', 'add', 'edit-account', 'edit-item', 'add-recurring', 'apply'] as const;

it.each(householdApprovalCases)('forwards only accepted MCP approval for Household %s', async (kind) => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-mcp-household-'));
  const scopeId = crypto.randomUUID();
  const id = crypto.randomUUID();
  const value = { id, name: 'Joint cash', openingDate: '2026-12-21' };
  const opening = { openingMinor: '-120', openingDate: '2026-12-01' };
  const item = { itemId: crypto.randomUUID(), changes: { quantity: '2', unitPriceMinor: null } };
  const recurring = {
    id,
    description: 'Synthetic rent',
    payerId: crypto.randomUUID(),
    amountMinor: '400',
    dayOfMonth: 3,
  };
  const configs = {
    void: {
      tool: 'nive_household_expense_void',
      input: { id },
      operations: [{ kind: 'void-expense', id }],
    },
    add: {
      tool: 'nive_household_account_add',
      input: { value },
      operations: [{ kind: 'add-account', value: { ...value, openingMinor: '0' } }],
    },
    'edit-account': {
      tool: 'nive_household_account_edit',
      input: { id, changes: opening },
      operations: [{ kind: 'edit-account', id, changes: opening }],
    },
    'edit-item': {
      tool: 'nive_household_purchase_item_edit',
      input: { id, ...item },
      operations: [{ kind: 'edit-purchase-item', id, ...item }],
    },
    'add-recurring': {
      tool: 'nive_household_recurring_add',
      input: { value: recurring },
      operations: [{ kind: 'add-recurring', value: recurring }],
    },
    apply: {
      tool: 'nive_household_apply',
      input: {
        operations: [
          { kind: 'add-account', value },
          { kind: 'archive-account', id },
        ],
      },
      operations: [
        { kind: 'add-account', value: { ...value, openingMinor: '0' } },
        { kind: 'archive-account', id },
      ],
    },
  };
  const { tool, input, operations } = configs[kind];
  const entryIds = operations.map(() => id);
  const digest = 'a'.repeat(64);
  const review = { scopeId, revision: 7, lines: ['Synthetic Household plan'] };
  const applied = vi.fn();
  const invoke = vi
    .spyOn(VaultAgent.prototype, 'invoke')
    .mockImplementation(async (command, _notify, _confirm, signal, options) => {
      expect(command).toEqual({
        kind: 'household-write',
        operations,
      });
      const approved = await options?.approve?.(digest, signal, review);

      if (approved !== digest) {
        return { status: 'declined' };
      }

      applied();

      return { status: 'applied', data: { entryIds } };
    });
  const stop = await startVaultSocket(directory, 'https://nive.example.test');
  const client = new Client(
    { name: 'nive-household-test', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory },
    stderr: 'pipe',
  });
  const call = () => client.callTool({ name: tool, arguments: { scopeId, ...input } });
  let action: 'accept' | 'decline' = 'decline';

  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    expect(params.mode).toBe('form');
    expect(params.message).toContain(scopeId);
    expect(params.message).toContain('Revision 7');
    expect(params.message).toContain(review.lines[0]);
    expect(params.message).toContain(`SHA-256 ${digest}`);

    return { action };
  });

  try {
    await client.connect(transport);

    await expect(call()).resolves.toMatchObject({ structuredContent: { status: 'declined' } });

    expect(applied).not.toHaveBeenCalled();

    action = 'accept';

    await expect(call()).resolves.toMatchObject({
      structuredContent: { status: 'applied', data: { entryIds } },
    });

    expect(applied).toHaveBeenCalledOnce();
  } finally {
    invoke.mockRestore();
    stop();

    await client.close();

    await rm(directory, { recursive: true, force: true });
  }
});

it('reviews bootstrap and then applies a daily expense without a second form', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-mcp-bootstrap-'));
  const plan = bootstrapPlanSchema.parse({
    accounts: [{ name: 'Synthetic bootstrap checking', currency: 'MXN', openingMinor: '123' }],
    transactions: [],
    budgets: [],
  });
  const digest = await bootstrapDigest(plan);
  const movementId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const movement = {
    kind: 'expense',
    accountId: crypto.randomUUID(),
    amountMinor: '100',
    date: new Date().toISOString().slice(0, 10),
    note: 'Synthetic daily expense',
  };
  const invoke = vi
    .spyOn(VaultAgent.prototype, 'invoke')
    .mockImplementation(async (command, _notify, _confirm, signal, options) => {
      if (vaultCommand.parse(command).kind === 'bootstrap') {
        expect(command).toEqual({ kind: 'bootstrap', plan });

        await expect(options?.approve?.(digest, signal)).resolves.toBe(digest);

        return { status: 'applied' };
      }

      expect(command).toEqual({
        kind: 'finance-write',
        requestId,
        operation: { kind: 'add_transaction', movement, category: 'Books' },
      });

      return { status: 'applied', data: { results: [{ movementId }] } };
    });
  const stop = await startVaultSocket(directory, 'https://nive.example.test');
  const client = new Client(
    { name: 'nive-bootstrap-test', version: '1.0.0' },
    {
      capabilities: { elicitation: { form: {} } },
    },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory, NIVE_WEB_ORIGIN: 'https://nive.example.test' },
    stderr: 'pipe',
  });
  const call = () => client.callTool({ name: 'nive_bootstrap', arguments: { plan } });
  let action: 'accept' | 'decline' | 'cancel' = 'decline';

  const elicit = vi.fn(({ params }: { params: { mode?: string; message: string } }) => {
    expect(params).toMatchObject({ mode: 'form', requestedSchema: { type: 'object', properties: {} } });
    expect(params.message).toContain('Synthetic bootstrap checking');
    expect(params.message).toContain(`SHA-256 ${digest}`);

    return { action };
  });

  client.setRequestHandler(ElicitRequestSchema, elicit);

  try {
    await client.connect(transport);

    await expect(call()).resolves.toMatchObject({ structuredContent: { status: 'decline' } });

    action = 'cancel';

    await expect(call()).resolves.toMatchObject({ structuredContent: { status: 'cancel' } });

    expect(invoke).not.toHaveBeenCalled();

    action = 'accept';

    await expect(call()).resolves.toMatchObject({ structuredContent: { status: 'applied' } });

    await expect(
      client.callTool({ name: 'nive_add_transaction', arguments: { requestId, movement, category: 'Books' } }),
    ).resolves.toMatchObject({
      structuredContent: { status: 'applied', data: { results: [{ movementId }] } },
    });

    expect(elicit).toHaveBeenCalledTimes(3);
  } finally {
    invoke.mockRestore();
    stop();

    await client.close();

    await rm(directory, { recursive: true, force: true });
  }
});

it('reviews a share batch and a Household withdrawal through the official MCP client', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-mcp-sharing-'));
  const scopeId = crypto.randomUUID();
  const movementId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const share = { scopeId, movementIds: [movementId, crypto.randomUUID()], kind: 'expense' };
  const plan: ChangePlan = { requestId, operations: [{ kind: 'mark_household_withdrawal', movementId }] };
  const withdrawalDigest = await changePlanDigest(plan);
  const shareDigest = 'b'.repeat(64);
  const personal = { scopeId: crypto.randomUUID(), revision: 2 };
  const invoke = vi
    .spyOn(VaultAgent.prototype, 'invoke')
    .mockImplementation(async (command, _notify, _confirm, signal, options) => {
      if (vaultCommand.parse(command).kind === 'share-household') {
        expect(command).toEqual({ kind: 'share-household', share });
        const approved = await options?.approve?.(shareDigest, signal, {
          scopeId,
          revision: 4,
          personal,
          lines: ['Household members can see the entries.'],
        });

        return approved ? { status: 'applied', data: { results: [{ movementId }] } } : { status: 'declined' };
      }

      expect(command).toEqual({ kind: 'apply-plan', plan });

      await expect(options?.approve?.(withdrawalDigest, signal)).resolves.toBe(withdrawalDigest);

      return { status: 'applied', data: { results: [{ movementId }] } };
    });
  const stop = await startVaultSocket(directory, 'https://nive.example.test');
  const client = new Client(
    { name: 'nive-sharing-test', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory },
    stderr: 'pipe',
  });
  let action: 'accept' | 'decline' = 'decline';
  const elicit = vi.fn(({ params }: { params: { message: string } }) => {
    if (params.message.includes(shareDigest)) {
      expect(params.message).toContain('Household members can see the entries.');
      expect(params.message).toContain(`Personal ${personal.scopeId} · Revision 2`);
      expect(params.message).toContain(`Household ${scopeId} · Revision 4`);
    } else {
      expect(params.message).toContain(withdrawalDigest);
      expect(params.message).toContain(movementId);
    }

    return { action };
  });

  client.setRequestHandler(ElicitRequestSchema, elicit);

  try {
    await client.connect(transport);

    const callShare = () => client.callTool({ name: 'nive_share_household_expenses', arguments: share });
    const callWithdrawal = () =>
      client.callTool({
        name: 'nive_mark_household_withdrawal',
        arguments: { movementId, requestId },
      });

    await expect(callShare()).resolves.toMatchObject({ structuredContent: { status: 'declined' } });

    await expect(callWithdrawal()).resolves.toMatchObject({ structuredContent: { status: 'decline' } });

    expect(invoke).toHaveBeenCalledTimes(1);

    action = 'accept';

    await expect(callShare()).resolves.toMatchObject({ structuredContent: { status: 'applied' } });

    await expect(callWithdrawal()).resolves.toMatchObject({ structuredContent: { status: 'applied' } });

    await expect(client.callTool({ name: 'nive_apply_plan', arguments: { plan } })).resolves.toMatchObject({
      structuredContent: { status: 'applied' },
    });

    expect(elicit).toHaveBeenCalledTimes(5);
  } finally {
    invoke.mockRestore();
    stop();

    await client.close();

    await rm(directory, { recursive: true, force: true });
  }
});
