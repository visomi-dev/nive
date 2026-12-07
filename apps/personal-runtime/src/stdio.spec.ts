import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';

it('advertises signed-vault tools over official stdio', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-mcp-'));
  const client = new Client({ name: 'nive-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../dist/apps/personal-runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory },
    stderr: 'pipe',
  });

  try {
    await client.connect(transport);

    const available = await client.listTools();

    expect(available.tools.map((tool) => tool.name).sort()).toEqual([
      'nive_add_account',
      'nive_add_transaction',
      'nive_apply_plan',
      'nive_bootstrap',
      'nive_categorize_transaction',
      'nive_create_shopping_list',
      'nive_daily_summary',
      'nive_edit_transaction',
      'nive_list_accounts',
      'nive_list_budgets',
      'nive_list_shopping',
      'nive_list_transactions',
      'nive_prepare_import',
      'nive_propose_carryovers',
      'nive_record_purchase',
      'nive_set_budget',
      'nive_summary',
      'nive_update_shopping_list',
    ]);

    await expect(client.callTool({ name: 'nive_prepare_import', arguments: { groups: [] } })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: 'invalid_input' },
    });

    await expect(client.callTool({ name: 'nive_approve_import', arguments: {} })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: 'invalid' },
    });

    await expect(client.callTool({ name: 'nive_summary', arguments: {} })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: 'login_required' },
    });
  } finally {
    await client.close();

    await rm(directory, { recursive: true, force: true });
  }
});

it('asks the MCP client to approve the exact plan before calling the vault agent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-mcp-bootstrap-'));
  const client = new Client(
    { name: 'nive-bootstrap-test', version: '1.0.0' },
    {
      capabilities: { elicitation: { form: {} } },
    },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, '../../../dist/apps/personal-runtime/main.mjs')],
    env: { NIVE_RUNTIME_DIR: directory, NIVE_WEB_ORIGIN: 'https://nive.example.test' },
    stderr: 'pipe',
  });
  const plan = {
    accounts: [{ name: 'Synthetic bootstrap checking', currency: 'MXN', openingMinor: '123' }],
    transactions: [],
    budgets: [],
  };
  const call = () => client.callTool({ name: 'nive_bootstrap', arguments: { plan } });
  let action: 'accept' | 'decline' | 'cancel' = 'decline';

  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    expect(params).toMatchObject({ mode: 'form', requestedSchema: { type: 'object', properties: {} } });
    expect(params.message).toContain('Synthetic bootstrap checking');
    expect(params.message).toMatch(/SHA-256 [a-f0-9]{64}/);

    return { action };
  });

  try {
    await client.connect(transport);

    await expect(call()).resolves.toMatchObject({ structuredContent: { status: 'decline' } });

    action = 'cancel';

    await expect(call()).resolves.toMatchObject({ structuredContent: { status: 'cancel' } });

    action = 'accept';

    await expect(call()).resolves.toMatchObject({ structuredContent: { error: 'locked' } });
  } finally {
    await client.close();

    await rm(directory, { recursive: true, force: true });
  }
});
