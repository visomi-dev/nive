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

it.each([
  { language: undefined, locale: 'en' },
  { language: 'es', locale: 'es' },
])('returns the approved $locale Household link once over MCP stdio', async ({ language, locale }) => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-mcp-invite-'));
  const scopeId = crypto.randomUUID();
  const id = crypto.randomUUID();
  const digest = 'a'.repeat(64);
  const input = { email: 'demo@example.test', name: 'Demo Person' };
  const link = `https://nive.example.test/app/${locale}/household/invite#id=${id}&secret=${'A'.repeat(43)}`;
  const applied = vi.fn();
  const invoke = vi
    .spyOn(VaultAgent.prototype, 'invoke')
    .mockImplementation(async (command, _notify, _confirm, signal, options) => {
      expect(command).toEqual({ kind: 'household-invites', command: { action: 'create', ...input, language: locale } });
      const approved = await options?.approve?.(digest, signal, { scopeId, revision: 7, lines: [input.name] });

      if (approved !== digest) {
        return { status: 'declined' };
      }

      applied();

      return { status: 'invitation-created', data: { id, link, message: 'The link is shown only once.' } };
    });
  const stop = await startVaultSocket(directory, 'https://nive.example.test');
  const client = new Client(
    { name: 'nive-invite-test', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory },
    stderr: 'pipe',
  });
  const stderr: string[] = [];

  transport.stderr?.on('data', (data: Buffer) => stderr.push(data.toString('utf8')));

  let action: 'accept' | 'decline' = 'decline';

  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    expect(params.message).toContain(input.name);
    expect(params.message).not.toContain(link);

    return { action };
  });

  try {
    await client.connect(transport);

    const call = () => client.callTool({ name: 'nive_household_invite', arguments: { scopeId, ...input, language } });

    await expect(call()).resolves.toMatchObject({ structuredContent: { status: 'declined' } });

    expect(applied).not.toHaveBeenCalled();

    action = 'accept';

    const result = await call();

    expect(JSON.stringify(result).split(link)).toHaveLength(2);
    expect(stderr.join('')).not.toContain(link);
    expect(applied).toHaveBeenCalledOnce();
  } finally {
    invoke.mockRestore();
    stop();

    await client.close();

    await rm(directory, { recursive: true, force: true });
  }
});
