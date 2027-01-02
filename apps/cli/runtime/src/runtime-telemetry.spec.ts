import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';

import { runtimeCommandName } from './runtime-telemetry';

import { runtimeTools } from '@visomi-stack/web-shared-observability';

const dist = resolve(import.meta.dirname, '../../../../dist/apps/cli/runtime');
const exec = promisify(execFile);
const marker = 'SYNTHETIC_PRIVATE_RUNTIME_VALUE';
const processTimeoutMs = 5_000;
const vaultTools = ['nive_vault_status', 'nive_lock_vault', 'nive_discard_pending_changes'];
const profileTools = ['nive_household_create_profile', 'nive_household_rename_owner'];

it.each([
  [['accounts'], 'accounts list'],
  [['accounts', '--as-of', marker], 'accounts list'],
  [['accounts', 'add', '--name', marker], 'accounts add'],
  [['household', 'expense', 'edit', '--id', marker], 'household expense edit'],
  [['household', 'status', '--scope', marker], 'household status'],
  [['household', 'invites', '--scope', marker], 'household invites'],
  [['household', 'invite', '--email', marker], 'household invite'],
  [['household', 'invite', 'cancel', '--id', marker], 'household invite cancel'],
  [['summary', '--month', marker], 'summary'],
  [['spending', '--month', marker], undefined],
  [['months'], undefined],
  [['tx', 'source', '--id', marker], undefined],
  [['tx', 'revisions', '--id', marker], undefined],
  [['household', 'spending', '--scope', marker], undefined],
  [['household', 'months', '--scope', marker], undefined],
  [['household', 'members', '--scope', marker], undefined],
  [['household', 'profile', 'create', '--name', marker], undefined],
  [['household', 'profile', 'rename', '--name', marker], undefined],
  [['reminders', 'save', '--account', marker], 'reminders save'],
  [['accounts', marker], undefined],
  [['household', 'expense', marker], undefined],
  [['telemetry', 'enable'], undefined],
  [[marker], undefined],
])('recognizes only reviewed CLI command names for %j', (args, name) => {
  expect(runtimeCommandName(args)).toBe(name);
});

// The shared preference is exercised across two MCP processes and several cold CLI launches.
it('shares opt-in across live MCP and CLI processes and sends only anonymous activity without retries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-telemetry-'));
  const requests: { path?: string; method?: string; headers: Record<string, unknown>; body: unknown }[] = [];
  const reports = new EventEmitter();
  const server = createServer((request, response) => {
    void receive(request, response).catch(() => response.destroy());
  });

  async function receive(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
      chunks.push(chunk);
    }

    requests.push({
      path: request.url,
      method: request.method,
      headers: request.headers,
      body: JSON.parse(Buffer.concat(chunks).toString()),
    });

    response.writeHead(503).end();

    if (requests.length === 3) {
      reports.emit('received');
    }
  }

  await once(server.listen(0, '127.0.0.1'), 'listening');

  const env = {
    NIVE_RUNTIME_DIR: directory,
    NIVE_WEB_ORIGIN: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
  const cli = (args: string[], dnt = '0') =>
    exec(process.execPath, [join(dist, 'cli.mjs'), ...args], {
      env: { ...env, DO_NOT_TRACK: dnt },
      timeout: processTimeoutMs,
    });
  const connect = (client: Client, dnt: string) =>
    client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(dist, 'main.mjs')],
        env: { ...env, DO_NOT_TRACK: dnt },
      }),
    );
  const privateTool = { name: 'nive_add_account', arguments: { account: { name: marker }, prompt: marker } };
  const invite = {
    name: 'nive_household_invite',
    arguments: {
      email: 'invitee@example.test',
      name: marker,
      scopeId: crypto.randomUUID(),
    },
  };
  const active = new Client({ name: 'synthetic-runtime', version: '1.0.0' });
  const blocked = new Client({ name: 'synthetic-runtime-dnt', version: '1.0.0' });

  try {
    await Promise.all([connect(active, '0'), connect(blocked, '1')]);

    const { tools } = await active.listTools();

    expect(
      tools
        .map(({ name }) => name)
        .filter(
          (name) =>
            !name.startsWith('nive_household_purchase_') &&
            !name.startsWith('nive_household_transfer_') &&
            !name.startsWith('nive_household_account_') &&
            !/^nive_household_recurring_(add|edit|pause|resume)$/.test(name) &&
            name !== 'nive_household_accounts' &&
            name !== 'nive_household_to_pay' &&
            name !== 'nive_to_pay' &&
            name !== 'nive_share_household_expenses' &&
            name !== 'nive_mark_household_withdrawal' &&
            !/^nive_(set_account_balance|set_account_profile|rename_account|archive_account|void_transaction)$/.test(
              name,
            ) &&
            !/^nive_(list_merchants|get_merchant|review_merchant_matches)$/.test(name) &&
            name !== 'nive_item_history' &&
            name !== 'nive_household_item_history' &&
            !/^nive_(spending|list_months|transaction_source|transaction_history|household_spending|household_months|household_members|(?:household_)?shopping_comparison)$/.test(
              name,
            ),
        )
        .sort(),
    ).toEqual([...runtimeTools, 'nive_sat_import', ...vaultTools, ...profileTools].sort());

    await Promise.all([
      expect(cli(['telemetry', 'status'])).resolves.toMatchObject({ stdout: 'Runtime telemetry is off.\n' }),
      cli(['status']),
      active.callTool(privateTool),
    ]);

    await expect(cli(['telemetry', 'enable'])).resolves.toMatchObject({ stdout: 'Runtime telemetry is on.\n' });

    const preference = await stat(join(directory, 'telemetry-enabled'));

    expect(preference.mode & 0o777).toBe(0o600);

    await Promise.all([
      expect(cli(['telemetry', 'status'], '1')).resolves.toMatchObject({
        stdout: 'Runtime telemetry is off because DO_NOT_TRACK=1. The saved preference is enabled.\n',
      }),
      cli(['status'], '1'),
      blocked.callTool(privateTool),
    ]);

    expect(requests).toEqual([]);

    await Promise.all([active.callTool(privateTool), active.callTool(invite), cli(['status'])]);

    await active.callTool({ name: marker, arguments: privateTool.arguments });

    await active.callTool({ name: 'nive_household_purchase_plan', arguments: { date: marker } });

    await cli(['household', 'purchase', 'plan', '--date', marker]).catch(() => undefined);

    await active.callTool({ name: 'nive_household_to_pay', arguments: { date: marker } });

    await cli(['household', 'to-pay', '--date', marker]).catch(() => undefined);

    await active.callTool({ name: 'nive_to_pay', arguments: { date: marker } });

    await cli(['to-pay', '--date', marker]).catch(() => undefined);

    await active.callTool({ name: 'nive_household_accounts', arguments: { scopeId: marker } });

    await active.callTool({ name: 'nive_household_transfer_add', arguments: { value: { note: marker } } });

    await cli(['household', 'transfer', 'add', '--from', marker]).catch(() => undefined);

    for (const name of profileTools) {
      await active.callTool({ name, arguments: { name: marker } });
    }

    for (const name of vaultTools) {
      await active.callTool({ name });
    }

    if (requests.length < 3) {
      await once(reports, 'received', { signal: AbortSignal.timeout(processTimeoutMs) });
    }

    expect(requests).toHaveLength(3);
    expect(requests.map(({ body }) => body)).toEqual(
      expect.arrayContaining([
        { name: 'nive_add_account', outcome: 'rejected', durationMs: expect.any(Number) },
        { name: 'nive_household_invite', outcome: 'rejected', durationMs: expect.any(Number) },
        { name: 'status', outcome: 'success', durationMs: expect.any(Number) },
      ]),
    );

    for (const { body, headers, path, method } of requests) {
      expect(path).toBe('/api/telemetry/runtime');
      expect(method).toBe('POST');
      expect(body).not.toHaveProperty('arguments');

      for (const header of ['cookie', 'authorization', 'referer', 'origin', 'user-agent', 'traceparent']) {
        expect(headers).not.toHaveProperty(header);
      }
    }

    await expect(cli(['telemetry', 'disable'])).resolves.toMatchObject({ stdout: 'Runtime telemetry is off.\n' });

    await Promise.all([active.callTool(privateTool), cli(['status'])]);

    // Check for late sends from detached CLI processes and from failed deliveries.
    await delay(200);

    expect(requests).toHaveLength(3);
    const captured = JSON.stringify(requests);

    expect(captured).not.toContain(marker);
    expect(captured).not.toContain(invite.arguments.email);
    expect(captured).not.toContain(invite.arguments.scopeId);
  } finally {
    await Promise.all([active.close(), blocked.close()]);

    server.closeAllConnections();

    await new Promise<void>((done) => server.close(() => done()));

    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
