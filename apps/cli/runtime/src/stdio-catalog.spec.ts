import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';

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
    const { stdout: help } = await promisify(execFile)(
      process.execPath,
      [resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime/cli.mjs'), '--help'],
      { timeout: 7500 },
    );
    const catalogs = [
      'app/src/locales/messages.xlf',
      'app/src/locales/messages.es.xlf',
      'app/auth/src/locales/messages.es.xlf',
      'app/vault/src/locales/messages.es.xlf',
      'site/src/ui-docs.ts',
    ];
    const catalogCopy = await Promise.all(
      catalogs.map(async (path) => {
        const copy = await readFile(new URL(`../../../web/${path}`, import.meta.url), 'utf8');

        return { surface: path, copy };
      }),
    );
    const visibleCopy = [
      ...catalogCopy,
      { surface: 'CLI help', copy: help },
      ...available.tools.map(({ name, title, annotations, description }) => ({
        surface: name,
        copy: `${title ?? ''}\n${annotations?.title ?? ''}\n${description ?? ''}`,
      })),
    ];

    for (const { surface, copy } of visibleCopy) {
      expect(copy.normalize('NFKD').replaceAll(/\p{M}/gu, ''), surface).not.toMatch(/synthetic|sintetic/i);
    }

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
      'nive_get_merchant',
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
      'nive_household_invite',
      'nive_household_invite_cancel',
      'nive_household_invites',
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
      'nive_list_merchants',
      'nive_list_months',
      'nive_list_payment_reminders',
      'nive_list_shopping',
      'nive_list_transactions',
      'nive_mark_household_withdrawal',
      'nive_mark_payment_reminder_paid',
      'nive_postpone_payment_reminder',
      'nive_prepare_import',
      'nive_preview_file',
      'nive_propose_carryovers',
      'nive_propose_debt_plan',
      'nive_propose_debt_plan_cancellation',
      'nive_propose_goal_contributions',
      'nive_record_purchase',
      'nive_record_valuation',
      'nive_remove_payment_reminder',
      'nive_rename_account',
      'nive_review_merchant_matches',
      'nive_save_payment_reminder',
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
      'nive_household_invites',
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
