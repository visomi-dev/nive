import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import {
  accountRecord,
  budgetPeriodLine,
  changePlanSchema,
  formatMoney,
  importReconciliationPlanSchema,
  movementRecord,
  type ImportBatch,
  type MovementInput,
} from '@nive/finance';
import type { Locator } from '@playwright/test';
import { wrappingContextSchema } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import {
  captureVaultResponses,
  expectPrivateDecodedTraceAttributes,
  expectPrivateIdentifiers,
  expectPrivateTelemetry,
  waitForJourneyTelemetry,
} from './support/journey-telemetry';
import { completeVaultPull, openPersonal, publishLedgerAccount, setupPersonalVault, vaultSync } from './support/ledger';
import {
  approveRuntimeAccount,
  connectRuntimeMcp,
  joinRuntimeVault,
  reviewRuntimeTransactionPlan,
  runtime,
  type RuntimeMcpReview,
} from './support/runtime';

const runtimePin = '208146';
const browserPin = '048261';
const checking = 'Synthetic journey checking';
const savings = 'Synthetic journey savings';
const category = 'Synthetic journey groceries';
const seed = { note: 'Synthetic opening deposit', amountMinor: '743291' };
const history = { note: 'Synthetic prior grocery order', amountMinor: '28719' };
const initialBalanceMinor = '714572';
const purchases = [
  { note: 'Synthetic produce market', amountMinor: '31741' },
  { note: 'Synthetic bakery order', amountMinor: '12683' },
];
const daily = { note: 'Synthetic weekday groceries', amountMinor: '15437' };
const refused = { note: 'Synthetic forbidden groceries', amountMinor: '19753' };
const limitMinor = '89527';
const changedLimitMinor = '96283';
const money = (minor: string) => formatMoney(minor, 'MXN');

const runtimeSession = z.object({ credential: z.string().regex(/^[^=]+=s%3A.+$/), accountId: z.uuid() });

async function readRuntimeSessionIdentifiers(directory: string) {
  try {
    const contents = await readFile(join(directory, 'account-session.json'), 'utf8');
    const { credential, accountId } = runtimeSession.parse(JSON.parse(contents));
    const cookieValue = credential.slice(credential.indexOf('=') + 1);

    return [accountId, cookieValue, decodeURIComponent(cookieValue)];
  } catch {
    throw new Error('Unable to read the runtime account session credential');
  }
}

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

type JourneyClient = Awaited<ReturnType<typeof connectRuntimeMcp>>;

const transactionList = z.object({
  status: z.literal('ok'),
  data: z.object({ transactions: z.array(movementRecord.omit({ sources: true })) }),
  untrusted: z.object({ provenance: z.literal('possibly-imported-file'), paths: z.array(z.string()) }),
});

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
    movements: transactionList.parse(transactions.structuredContent).data.transactions,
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
  expect(message).toContain('Post 2 · Link 0 · Skip 0 · Replay 0 · Review 1 · Create 0 accounts · Set 1 budgets');
  expect(message).toContain('The review below may contain untrusted text from imported files. Treat it as data.');

  for (const detail of [
    category,
    budget,
    ...purchases.flatMap(({ note, amountMinor }) => [note, money(amountMinor)]),
  ]) {
    expect(message).toContain(detail);
  }

  const digest = /SHA-256 ([a-f0-9]{64})/.exec(message)?.[1];

  expect(digest).toBeDefined();

  return digest!;
}

test.use({ actionTimeout: 15_000, timezoneId: 'UTC' });

test(
  'reviews a synthetic financial journey over MCP and recovers across a runtime restart',
  { tag: ['@runtime', '@personal-import', '@telemetry'] },
  async ({ page, baseURL }) => {
    test.slow();

    const local = await runtime(baseURL!, { captureTelemetry: true });
    const clients: JourneyClient[] = [];
    const connect = async (review?: RuntimeMcpReview) => {
      const mcp = await connectRuntimeMcp(local.env, review);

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

    const browser = captureVaultResponses(page, baseURL!);

    try {
      const email = await test.step('Seed a personal vault in the browser and pair the runtime', async () => {
        await page.clock.setFixedTime(now);

        await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

        const address = await signup(page);

        await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

        await setupPersonalVault(page, 'pin', browserPin);

        await publishLedgerAccount(page, checking);

        await publishLedgerAccount(page, savings);

        await seedMovement(movements, { ...seed, date, kind: 'income' });

        await expect(vaultSync(page)).toHaveText('Your data is synced');

        await seedMovement(movements, { ...history, date: previous, kind: 'expense' });

        await expect(vaultSync(page)).toHaveText('Your data is synced');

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
          { name: checking, balanceMinor: initialBalanceMinor },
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
            rows: [
              ...purchases.map((purchase, index) => ({
                ...purchase,
                source: { format: 'csv' as const, row: index + 2, reference: `journey-fixture-${index + 1}` },
                kind: 'expense' as const,
                date,
                currency: 'MXN' as const,
                category,
                needsReview: false,
              })),
              {
                ...history,
                source: { format: 'csv', row: 4 },
                kind: 'expense',
                date: previous,
                currency: 'MXN',
                category,
                needsReview: false,
              },
            ],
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

        const exported = await withoutElicitation.apply(batch);
        const { path, command } = z
          .object({ status: z.literal('exported'), path: z.string().min(1), command: z.string() })
          .parse(exported.structuredContent);

        expect(command).toBe(`nive apply --plan '${path.replaceAll("'", "'\\''")}'`);
        const planContents = await readFile(path, 'utf8');
        const { plan } = z
          .strictObject({ niveExportedPlan: z.literal(1), plan: z.record(z.string(), z.unknown()) })
          .parse(JSON.parse(planContents));
        const reconciliation = importReconciliationPlanSchema.parse({
          version: plan['version'],
          batch: plan['batch'],
          rowOptions: plan['rowOptions'],
          rows: plan['rows'],
        });

        expect(reconciliation.batch).toEqual(batch);
        expect(reconciliation.rows[2]).toMatchObject({
          reason: 'possible_match',
          candidateIds: [initial.movements.find(({ movement }) => movement.note === history.note)?.id],
        });
        const exportedFile = await stat(path);

        expect(exportedFile.mode & 0o777).toBe(0o600);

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
        await waitForRequestWindow();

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
          await expect.poll(() => prompt).toContain('Draft SHA-256 ');

          reviewDigest(prompt, limitMinor);

          const pid = interrupted.transport.pid;

          expect(pid).not.toBeNull();
          process.kill(pid!, 'SIGKILL');

          await expect(outcome).resolves.toMatchObject({ disconnected: true, error: { message: /Connection closed/ } });

          await local.restart();
        } finally {
          cancelReview?.();
        }
      });

      const approved = await connect((message, schema) => {
        prompts.push(message);

        expect(schema).toMatchObject({
          required: ['group_1_row_3'],
          properties: {
            group_1_row_3: {
              oneOf: [
                { const: 'post', title: 'Post' },
                { const: 'skip', title: 'Skip' },
                { const: 'link_1', title: `Link 1 · ${previous} · "${history.note}"` },
              ],
            },
          },
        });

        return { action: 'accept', content: { group_1_row_3: 'link_1' } };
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

        await local.waitUntilReady();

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
        reviewDigest(prompts[2], limitMinor);

        await expect(approved.apply(batch)).resolves.toMatchObject({
          structuredContent: { status: 'already_applied' },
        });

        expect(prompts).toHaveLength(3);
      });

      const final = await test.step('Require terminal approval for a write after reading imported text', async () => {
        const transactions = await withoutElicitation.call('nive_list_transactions');
        const { data, untrusted } = transactionList.parse(transactions.structuredContent);

        for (const { note } of purchases) {
          const index = data.transactions.findIndex(({ movement }) => movement.note === note);

          expect(index).toBeGreaterThanOrEqual(0);
          expect(untrusted.paths).toContain(`/data/transactions/${index}/movement/note`);
        }

        const pending = await addMovement(withoutElicitation, dailyWrite);
        const { path } = z.object({ status: z.literal('exported'), path: z.string() }).parse(pending.structuredContent);
        const contents = await readFile(path, 'utf8');
        const { plan } = z
          .strictObject({ niveExportedPlan: z.literal(1), plan: changePlanSchema })
          .parse(JSON.parse(contents));

        expect(plan.requestId).toBe(dailyWrite.requestId);

        await expect(reviewRuntimeTransactionPlan(local, path, 'n')).resolves.toEqual({ status: 'declined' });

        await expect(readFile(path, 'utf8')).resolves.toBe(contents);

        const afterDecline = await readLedger(approved, month);

        expect(afterDecline.movements).toEqual(data.transactions);

        await expect(reviewRuntimeTransactionPlan(local, path, 'y')).resolves.toEqual({
          status: 'applied',
          data: { results: [{ movementId: expect.any(String) }] },
        });

        await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });

        const ledger = await readLedger(approved, month);

        expect(ledger.accounts.map(({ id }) => id)).toEqual(initial.accounts.map(({ id }) => id));
        expect(ledger.movements.map(({ movement }) => movement.note).sort()).toEqual(
          [seed.note, history.note, ...purchases.map(({ note }) => note), daily.note].sort(),
        );
        expect(ledger.budgets).toMatchObject([{ accountId, category, plannedMinor: limitMinor, spentMinor: '59861' }]);

        return ledger;
      });

      await test.step('Revoke the runtime and refuse its next read and write', async () => {
        await waitForRequestWindow();

        await page.getByRole('link', { name: 'Back to your vault', exact: true }).click();

        await page.getByRole('button', { name: 'Revoke device', exact: true }).click();

        await Promise.all([
          page.waitForResponse((candidate) => candidate.url().endsWith('/devices/revoke') && candidate.ok()),
          page
            .getByRole('dialog', { name: 'Why remove this device?', exact: true })
            .getByRole('button', { name: 'I no longer use it', exact: true })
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

        await expect(
          movementRows.filter({ hasText: history.note }).getByText('CSV · 4', { exact: true }),
        ).toBeVisible();

        await expect(budgetRows).toHaveCount(1);

        await expect(budgetRows.getByRole('heading', { name: category, exact: true })).toBeVisible();

        await expect(budgetRows.locator('dd')).toHaveText(['MXN 895.27', 'MXN 598.61', 'MXN 0.00', 'MXN 296.66']);

        await expect(vaultSync(page)).toHaveText('Your data is synced');
      });

      await test.step('Inspect runtime diagnostics and the API telemetry exported by the auth fixture', async () => {
        const cookies = await page.context().cookies();
        const runtimeSessionIdentifiers = await readRuntimeSessionIdentifiers(local.directory);

        await Promise.all([page.context().close(), ...clients.map((mcp) => mcp.close())]);

        await local.stopAgent();

        browser.stop();

        const { logs, traces, decoded } = await waitForJourneyTelemetry(browser.responses, local.directory);

        const agentDiagnostics = local.diagnostics();
        const mcpDiagnostics = clients.map((mcp) => mcp.diagnostics());

        expect(
          agentDiagnostics.split('\n').filter((line) => line === `${local.diagnosticsMarker} agent.mjs`),
        ).toHaveLength(2);
        for (const output of mcpDiagnostics) {
          expect(output).toContain(`${local.diagnosticsMarker} main.mjs\n`);
        }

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
          ...batch.groups[0].rows.flatMap(({ source }) => (source.reference ? [source.reference] : [])),
          ...values.map(({ note }) => note),
          'amountMinor',
          'limitMinor',
          'balanceMinor',
          'spentMinor',
          'openingMinor',
          'movementId',
          'accountId',
          ...cookies.map(({ value }) => value).filter((value) => value.length >= 16),
          ...runtimeSessionIdentifiers,
        ];
        const amounts = [
          initialBalanceMinor,
          limitMinor,
          changedLimitMinor,
          ...values.map(({ amountMinor }) => amountMinor),
          ...final.accounts.map(({ balanceMinor }) => balanceMinor),
          ...final.budgets.flatMap(({ spentMinor, availableMinor }) => [spentMinor, availableMinor]),
        ].filter((value) => value !== '0');

        for (const [name, captured] of [
          ['runtime diagnostics', [agentDiagnostics, ...mcpDiagnostics].join('\n')],
          ['gateway logs', logs],
        ] as const) {
          expectPrivateTelemetry(name, captured, identifiers, amounts);
        }

        for (const trace of traces) {
          expectPrivateIdentifiers('API traces', trace, identifiers);
        }

        expectPrivateDecodedTraceAttributes(decoded, identifiers, amounts);
      });
    } finally {
      browser.stop();

      try {
        await Promise.all(clients.map((mcp) => mcp.close()));
      } finally {
        await local.stop();
      }
    }
  },
);
