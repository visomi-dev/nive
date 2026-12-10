import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema, LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  accountRecord,
  budgetPeriodLine,
  formatMoney,
  movementRecord,
  type ImportBatch,
  type MovementInput,
} from '@nive/finance';
import { workspaceRoot } from '@nx/devkit';
import type { Locator } from '@playwright/test';
import { wrappingContextSchema } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { completeVaultPull, openPersonal, publishLedgerAccount, setupPersonalVault, vaultSync } from './support/ledger';
import { approveRuntimeAccount, joinRuntimeVault, runtime } from './support/runtime';

const runtimePin = '208146';
const browserPin = '048261';
const checking = 'Synthetic journey checking';
const savings = 'Synthetic journey savings';
const category = 'Synthetic journey groceries';
const seed = { note: 'Synthetic opening deposit', amountMinor: '743291' };
const history = { note: 'Synthetic prior grocery order', amountMinor: '28719' };
const purchases = [
  { note: 'Synthetic produce market', amountMinor: '31741' },
  { note: 'Synthetic bakery order', amountMinor: '12683' },
];
const daily = { note: 'Synthetic weekday groceries', amountMinor: '15437' };
const refused = { note: 'Synthetic forbidden groceries', amountMinor: '19753' };
const limitMinor = '89527';
const changedLimitMinor = '96283';
const money = (minor: string) => formatMoney(minor, 'MXN');

async function seedMovement(
  movements: Locator,
  movement: Pick<MovementInput, 'kind' | 'date' | 'note' | 'amountMinor'>,
) {
  await movements.getByLabel('Movement type', { exact: true }).first().selectOption(movement.kind);

  await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${checking} (MXN)` });

  await movements.getByLabel('Date', { exact: true }).fill(movement.date);

  await movements.getByLabel('Amount', { exact: true }).fill(money(movement.amountMinor));

  await movements.getByLabel('Note', { exact: true }).fill(movement.note);

  if (movement.kind === 'expense') {
    await movements.getByRole('textbox', { name: 'Category', exact: true }).fill(category);
  }

  await movements.getByRole('button', { name: 'Save movement', exact: true }).click();

  await expect(movements.getByText(movement.note, { exact: true })).toBeVisible();
}

type Review = (message: string) =>
  | { action: 'accept' | 'decline'; content?: Record<string, never> }
  | Promise<{
      action: 'cancel';
    }>;

async function connectRuntime(env: NodeJS.ProcessEnv, diagnostics: string[], review?: Review) {
  const client = new Client(
    { name: 'nive-agent-journey', version: '1.0.0' },
    review ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(workspaceRoot, 'dist/apps/personal-runtime/main.mjs')],
    env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    stderr: 'pipe',
  });

  transport.stderr?.on('data', (chunk: Buffer) => diagnostics.push(chunk.toString('utf8')));
  client.setNotificationHandler(LoggingMessageNotificationSchema, ({ params }) => {
    diagnostics.push(JSON.stringify(params));
  });

  if (review) {
    client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
      expect(params).toMatchObject({ mode: 'form', requestedSchema: { type: 'object', properties: {} } });

      return review(params.message);
    });
  }

  try {
    await client.connect(transport);
  } catch (error) {
    await client.close();

    throw error;
  }

  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }, undefined, { timeout: 20_000 });

  return {
    client,
    transport,
    call,
    apply: (batch: ImportBatch) => call('nive_prepare_import', batch),
  };
}

type JourneyClient = Awaited<ReturnType<typeof connectRuntime>>;

async function readLedger({ call }: JourneyClient, month: string) {
  const accounts = await call('nive_list_accounts');
  const transactions = await call('nive_list_transactions');
  const budgets = await call('nive_list_budgets', { month });

  return {
    accounts: z
      .object({
        status: z.literal('ok'),
        data: z.object({
          accounts: z.array(accountRecord.extend({ balanceMinor: z.string() })),
        }),
      })
      .parse(accounts.structuredContent).data.accounts,
    movements: z
      .object({
        status: z.literal('ok'),
        data: z.object({
          transactions: z.array(movementRecord.omit({ sources: true })),
        }),
      })
      .parse(transactions.structuredContent).data.transactions,
    budgets: z
      .object({
        status: z.literal('ok'),
        data: z.object({
          budgets: z.array(budgetPeriodLine),
        }),
      })
      .parse(budgets.structuredContent).data.budgets,
  };
}

function reviewDigest(message: string, budget: string) {
  expect(message).toContain('Post 2 rows, skip 0 duplicates, create 0 accounts, set 1 budgets');

  for (const detail of [category, budget, ...purchases.flatMap(({ note, amountMinor }) => [note, amountMinor])]) {
    expect(message).toContain(detail);
  }

  const digest = /SHA-256 ([a-f0-9]{64})/.exec(message)?.[1];

  expect(digest).toBeDefined();

  return digest!;
}

async function telemetryFiles() {
  const directory = process.env['E2E_TELEMETRY_DIR']!;
  const [logs, exports] = await Promise.all([
    readFile(join(directory, 'gateway.log'), 'utf8'),
    readFile(join(directory, 'otlp-traces.jsonl'), 'utf8'),
  ]);
  const traces = exports
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => Buffer.from(JSON.parse(line) as string, 'base64'));

  return { logs, traces };
}

function expectPrivateTelemetry(name: string, captured: Buffer, identifiers: string[], amounts: string[]) {
  // Compare numeric tokens so a timing sample or opaque trace ID cannot match by substring.
  const tokens = new Set(captured.toString().match(/(?<![\da-f.])\d+(?:\.\d+)?(?![\da-f.])/gi));

  expect(
    identifiers.filter((value) => captured.includes(value)),
    name,
  ).toEqual([]);
  expect(
    amounts.filter((amount) => tokens.has(amount) || tokens.has(money(amount))),
    name,
  ).toEqual([]);
}

test.use({ actionTimeout: 15_000, timezoneId: 'UTC' });

test(
  'reviews a synthetic financial journey over MCP and recovers across a runtime restart',
  { tag: ['@runtime', '@personal-import', '@telemetry'] },
  async ({ page, baseURL }) => {
    test.slow();

    const local = await runtime(baseURL!);
    const clients: JourneyClient[] = [];
    const diagnostics: string[] = [];
    const connect = async (review?: Review) => {
      const mcp = await connectRuntime(local.env, diagnostics, review);

      clients.push(mcp);

      return mcp;
    };
    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString().slice(0, 10);
    const month = date.slice(0, 7);
    const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });
    const movements = page.getByRole('region', { name: 'Movements', exact: true });
    const movementRows = movements.getByRole('list', { name: 'Movement list' }).getByRole('listitem');
    const budgetRows = page.getByRole('list', { name: 'Budget lines' }).locator(':scope > li');

    try {
      const email = await test.step('Seed a personal vault in the browser and pair the runtime', async () => {
        await page.clock.setFixedTime(now);

        await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

        const address = await signup(page);

        await page.getByRole('main').getByRole('link', { name: 'Personal finances', exact: true }).click();

        await setupPersonalVault(page, 'pin', browserPin);

        await publishLedgerAccount(page, checking);

        await publishLedgerAccount(page, savings);

        await seedMovement(movements, { ...seed, date, kind: 'income' });

        await expect(vaultSync(page)).toHaveText('Vault synced');

        await seedMovement(movements, { ...history, date: previous, kind: 'expense' });

        await expect(vaultSync(page)).toHaveText('Vault synced');

        const approval = await page.context().newPage();

        try {
          await approveRuntimeAccount(approval, local.env, address);
        } finally {
          await approval.close();
        }

        await joinRuntimeVault(page, local, runtimePin, browserPin);

        return address;
      });

      const prompts: string[] = [];
      const declined = await connect((message) => {
        prompts.push(message);

        return { action: 'decline' };
      });

      const initial = await test.step('Read the existing ledger over MCP stdio', async () => {
        expect(declined.client.getServerVersion()?.name).toBe('nive-personal');

        const ledger = await readLedger(declined, month);

        expect(ledger.accounts).toMatchObject([
          { name: checking, balanceMinor: '714572' },
          { name: savings, balanceMinor: '0' },
        ]);
        expect(ledger.movements).toMatchObject([
          { movement: { ...seed, kind: 'income' } },
          { movement: { ...history, kind: 'expense' }, category },
        ]);
        expect(ledger.budgets).toEqual([]);

        return ledger;
      });

      const accountId = initial.accounts[0].id;
      const snapshot = await readFile(join(local.directory, 'vault.json'), 'utf8');
      const { enrollment } = JSON.parse(snapshot) as { enrollment: { binding: unknown } };
      const binding = wrappingContextSchema.parse(enrollment.binding);
      const batch: ImportBatch = {
        requestId: crypto.randomUUID(),
        groups: [
          {
            account: { id: accountId },
            rows: purchases.map((purchase, index) => ({
              ...purchase,
              source: { format: 'csv', row: index + 2, reference: `journey-fixture-${index + 1}` },
              kind: 'expense',
              date,
              currency: 'MXN',
              category,
              needsReview: false,
            })),
            budgets: [{ month, category, limitMinor, basisMonths: [previous.slice(0, 7)] }],
          },
        ],
      };
      const addMovement = (mcp: JourneyClient, input: { requestId: string; movement: MovementInput }) =>
        mcp.call('nive_add_transaction', { ...input, category });
      const dailyWrite = {
        requestId: crypto.randomUUID(),
        movement: { ...daily, kind: 'expense', date, accountId },
      } as const;
      const deniedWrite = {
        requestId: crypto.randomUUID(),
        movement: { ...refused, kind: 'expense', date, accountId },
      } as const;
      const withoutElicitation = await connect();

      const digest = await test.step('Decline the plan and require human approval for changes', async () => {
        await expect(declined.call('nive_prepare_import', { ...batch, approved: true })).resolves.toMatchObject({
          isError: true,
          structuredContent: { error: 'invalid_input' },
        });

        expect(prompts).toHaveLength(0);

        await expect(withoutElicitation.apply(batch)).resolves.toMatchObject({
          structuredContent: { status: 'exported', command: expect.stringContaining('nive apply --plan') },
        });

        await expect(declined.apply(batch)).resolves.toMatchObject({ structuredContent: { status: 'decline' } });

        expect(prompts).toHaveLength(1);
        const originalDigest = reviewDigest(prompts[0], limitMinor);

        const afterDecline = await readLedger(declined, month);

        expect(afterDecline).toEqual(initial);

        const group = batch.groups[0];
        const changed = {
          ...batch,
          groups: [
            {
              ...group,
              budgets: [{ ...group.budgets[0], limitMinor: changedLimitMinor }],
            },
          ],
        };

        await expect(declined.apply(changed)).resolves.toMatchObject({ structuredContent: { status: 'decline' } });

        expect(prompts).toHaveLength(2);
        expect(reviewDigest(prompts[1], changedLimitMinor)).not.toBe(originalDigest);

        return originalDigest;
      });

      await test.step('Kill both runtime processes with approval pending', async () => {
        let prompt = '';
        let cancelReview: (() => void) | undefined;
        const interrupted = await connect((message) => {
          prompt = message;

          return new Promise<{ action: 'cancel' }>((resolve) => {
            cancelReview = () => resolve({ action: 'cancel' });
          });
        });
        const outcome = interrupted.apply(batch).then(
          () => ({ disconnected: false }),
          (error: unknown) => ({ disconnected: true, error }),
        );

        try {
          await expect.poll(() => prompt).toContain(`SHA-256 ${digest}`);

          const pid = interrupted.transport.pid;

          expect(pid).not.toBeNull();
          process.kill(pid!, 'SIGKILL');

          await expect(outcome).resolves.toMatchObject({ disconnected: true, error: { message: /Connection closed/ } });

          await local.restart();
        } finally {
          cancelReview?.();
        }
      });

      const approved = await connect((message) => {
        prompts.push(message);

        return { action: 'accept', content: {} };
      });

      await test.step('Unlock and approve the original plan, then replay the identical request', async () => {
        await expect(approved.call('nive_list_accounts')).resolves.toMatchObject({
          isError: true,
          structuredContent: { error: 'locked' },
        });

        await expect(addMovement(approved, deniedWrite)).resolves.toMatchObject({
          isError: true,
          structuredContent: { error: 'locked' },
        });

        const unlock = local.command(['unlock']);

        try {
          await unlock.respond('Vault PIN: ', runtimePin);

          await unlock.success();
        } finally {
          unlock.child.kill();
        }

        const recovered = await readLedger(approved, month);

        expect(recovered).toEqual(initial);

        await expect(approved.apply(batch)).resolves.toMatchObject({ structuredContent: { status: 'applied' } });

        expect(prompts).toHaveLength(3);
        expect(reviewDigest(prompts[2], limitMinor)).toBe(digest);

        await expect(approved.apply(batch)).resolves.toMatchObject({
          structuredContent: { status: 'already_applied' },
        });

        expect(prompts).toHaveLength(3);
      });

      const final =
        await test.step('Record a daily movement without elicitation and inspect the resulting ledger', async () => {
          await expect(addMovement(withoutElicitation, dailyWrite)).resolves.toMatchObject({
            structuredContent: { status: 'applied', data: { results: [{ movementId: expect.any(String) }] } },
          });

          const ledger = await readLedger(approved, month);

          expect(ledger.accounts.map(({ id }) => id)).toEqual(initial.accounts.map(({ id }) => id));
          expect(ledger.movements.map(({ movement }) => movement.note).sort()).toEqual(
            [seed.note, history.note, ...purchases.map(({ note }) => note), daily.note].sort(),
          );
          expect(ledger.budgets).toMatchObject([
            { accountId, category, plannedMinor: limitMinor, spentMinor: '59861' },
          ]);

          return ledger;
        });

      const revocation = await test.step('Revoke the runtime and refuse its next read and write', async () => {
        await waitForRequestWindow();

        await page.getByRole('link', { name: 'Back to vault workspace', exact: true }).click();

        await page.getByRole('button', { name: 'Revoke device', exact: true }).click();

        const [response] = await Promise.all([
          page.waitForResponse((candidate) => candidate.url().endsWith('/devices/revoke') && candidate.ok()),
          page
            .getByRole('dialog', { name: 'Secure this vault', exact: true })
            .getByRole('button', { name: 'Confirm', exact: true })
            .click(),
        ]);

        await expect
          .poll(() => approved.call('nive_list_accounts'), { timeout: 15_000 })
          .toMatchObject({
            isError: true,
            structuredContent: { error: 'revoked' },
          });

        await expect
          .poll(async () => {
            const state = await readFile(join(local.directory, 'vault.json'), 'utf8');

            return JSON.parse(state) as unknown;
          })
          .toMatchObject({ revoked: true, keys: {}, units: {} });

        await expect(addMovement(approved, deniedWrite)).resolves.toMatchObject({
          isError: true,
          structuredContent: { error: 'revoked' },
        });

        return response;
      });

      await test.step('See each account, movement and budget once in the browser', async () => {
        await completeVaultPull(page, () => openPersonal(page).click());

        await expect(accounts.getByRole('listitem')).toHaveCount(2);

        await expect(accounts.getByText(`${checking} · MXN 6,547.11`, { exact: true })).toHaveCount(1);

        await expect(accounts.getByText(`${savings} · MXN 0.00`, { exact: true })).toHaveCount(1);

        await expect(movementRows).toHaveCount(5);

        for (const row of [seed, history, ...purchases, daily]) {
          const movement = movementRows.filter({ has: page.getByText(row.note, { exact: true }) });

          await expect(movement).toHaveCount(1);

          await expect(movement).toContainText(
            Number(money(row.amountMinor)).toLocaleString('en-US', {
              minimumFractionDigits: 2,
            }),
          );
        }

        await expect(budgetRows).toHaveCount(1);

        await expect(budgetRows.getByRole('heading', { name: category, exact: true })).toBeVisible();

        await expect(budgetRows.locator('dd')).toHaveText(['MXN 895.27', 'MXN 598.61', 'MXN 0.00', 'MXN 296.66']);

        await expect(vaultSync(page)).toHaveText('Vault synced');
      });

      await test.step('Inspect runtime diagnostics and the API telemetry exported by the auth fixture', async () => {
        const requestId = revocation.headers()['x-request-id'];

        expect(requestId).toBeTruthy();

        await expect
          .poll(
            async () => {
              const { logs, traces } = await telemetryFiles();
              const completion = logs.split('\n').find((line) => line.includes(requestId));

              if (!completion) {
                return false;
              }

              const record = JSON.parse(completion) as { traceId: string };

              return traces.some((trace) => trace.includes(Buffer.from(record.traceId, 'hex')));
            },
            { timeout: 10_000 },
          )
          .toBe(true);

        const { logs, traces } = await telemetryFiles();

        expect(traces.some((trace) => trace.includes('vault.sync.push'))).toBe(true);
        expect(traces.some((trace) => trace.includes('vault.sync.pull'))).toBe(true);

        const values = [seed, history, ...purchases, daily, refused];
        const identifiers = [
          checking,
          savings,
          category,
          email,
          digest,
          binding.deviceId,
          binding.ownerId,
          binding.key.scope.tenantId,
          batch.requestId,
          dailyWrite.requestId,
          deniedWrite.requestId,
          ...final.accounts.map(({ id }) => id),
          ...final.movements.map(({ id }) => id),
          ...batch.groups[0].rows.map(({ source }) => source.reference!),
          ...values.map(({ note }) => note),
          // These field names also catch numerically encoded OTLP attributes.
          'amountMinor',
          'limitMinor',
          'balanceMinor',
          'spentMinor',
          'openingMinor',
          'movementId',
          'accountId',
        ];
        const amounts = [
          limitMinor,
          changedLimitMinor,
          ...values.map(({ amountMinor }) => amountMinor),
          ...final.accounts.map(({ balanceMinor }) => balanceMinor),
          ...final.budgets.flatMap(({ spentMinor, availableMinor }) => [spentMinor, availableMinor]),
        ].filter((value) => value !== '0');

        for (const [name, captured] of [
          ['runtime diagnostics', Buffer.from([local.diagnostics(), ...diagnostics].join('\n'))],
          ['gateway logs', Buffer.from(logs)],
          ...traces.map((trace) => ['API traces', trace] as const),
        ] as const) {
          expectPrivateTelemetry(name, captured, identifiers, amounts);
        }
      });
    } finally {
      try {
        await Promise.all(clients.map(({ client }) => client.close()));
      } finally {
        await local.stop();
      }
    }
  },
);
