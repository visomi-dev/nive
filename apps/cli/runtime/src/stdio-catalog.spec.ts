import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';

import { runtimeToolCatalog } from './runtime-tool-catalog.fixture';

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

    expect(available.tools.map((tool) => tool.name).sort()).toEqual(runtimeToolCatalog);

    for (const name of [
      'nive_household_invites',
      'nive_household_members',
      'nive_household_months',
      'nive_household_shopping_comparison',
      'nive_household_spending',
      'nive_list_months',
      'nive_shopping_comparison',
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

    await expect(client.callTool({ name: 'nive_list_unsaved_changes' })).resolves.toMatchObject({
      structuredContent: { status: 'changes', changes: [] },
    });

    for (const name of ['nive_reapply_change', 'nive_discard_change']) {
      await expect(client.callTool({ name, arguments: { id: crypto.randomUUID() } })).resolves.toMatchObject({
        isError: true,
        structuredContent: { error: 'change_approval_required' },
      });
    }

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
