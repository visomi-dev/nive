/* eslint-disable max-lines -- Keep runtime browser ceremonies together in one auth shard. */
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { ImportRow } from '@nive/finance';
import { householdLedgerObjectId } from '@nive/household/access';
import { workspaceRoot } from '@nx/devkit';
import { exampleVaultWorkspacePageSchema, rosterSchema, syncReadSchema } from '@visomi-stack/shared-db';
import { z } from 'zod';
import type { Page } from '@playwright/test';

import { openMoreOptions } from './support/more-options';
import {
  authClientHeaders,
  continueAfterSignup,
  expect,
  saveRecoveryWords,
  signup,
  test,
  waitForRequestWindow,
} from './support/fixtures';
import {
  personalTopic,
  compactBrowserLedger,
  completeVaultPull,
  openPersonal,
  publishLedgerAccount,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';
import {
  approveRuntimeAccount,
  expectEncryptedRuntimeRecovery,
  joinRuntimeVault,
  type RuntimeFactory,
  type RuntimeFixture,
} from './support/runtime';
import { interruptRuntimePushFile } from './support/interrupt-runtime-push';
import { expectPairedImportReplay, writeRuntimeCsv } from './support/import';
import {
  addExpense,
  createHousehold,
  confirmHouseholdAccount,
  householdHome,
  householdSettings,
  householdSync,
  joinHousehold,
  localPin,
  openHousehold,
  removeHouseholdMember,
} from './support/household';

test.use({ actionTimeout: 15_000 });

const publishedHouseholdBundle = process.env['VIS332_PUBLISHED_MCP_BUNDLE'];
const publishedActivityBundle = process.env['ACTIVITY_RUNTIME_BUNDLE'];
const pin = '208146';
const pinOnlyWarning =
  'Warning: Your vault uses PIN-only protection. Someone with a copy of the vault file can guess the PIN offline.';

async function runtimeWithPushInterruption(runtime: RuntimeFactory, origin: string) {
  const previous = process.env['NODE_OPTIONS'];
  const preload = pathToFileURL(join(workspaceRoot, 'apps/web/app-e2e/auth/support/interrupt-runtime-push.ts'));

  process.env['NODE_OPTIONS'] = [previous, `--import=${preload.href}`].filter(Boolean).join(' ');

  try {
    const local = await runtime(origin, { publishedBundle: publishedHouseholdBundle });

    return local;
  } finally {
    if (previous === undefined) {
      delete process.env['NODE_OPTIONS'];
    } else {
      process.env['NODE_OPTIONS'] = previous;
    }
  }
}

async function capturePersonalActivity(page: Page, movement: string) {
  const directory = process.env['ACTIVITY_SCREENSHOT_DIR'];

  if (!directory || page.context().browser()?.browserType().name() !== 'chromium') {
    return;
  }

  const labels = {
    en: {
      title: 'AI assistant activity',
      pin: 'Your PIN',
      revisions: 'Revision history',
      mark: 'Saved with your AI assistant',
    },
    es: {
      title: 'Actividad de tu asistente de IA',
      pin: 'Tu PIN',
      revisions: 'Historial de cambios',
      mark: 'Guardado con tu asistente de IA',
    },
  };

  await page.setViewportSize({ width: 390, height: 844 });

  for (const locale of ['en', 'es'] as const) {
    const copy = labels[locale];

    await page.goto(`/app/${locale}/personal/movements`);

    await page.getByLabel(copy.pin, { exact: true }).fill('048261');

    const panel = page.locator('app-personal-activity-panel');
    const disclosure = panel.getByText(copy.title, { exact: true });
    const movementLink = page.getByRole('link', { name: new RegExp(movement) });

    const capture = async (state: string) => {
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });

        const dark = () => page.locator('app-root').evaluate((node) => node.classList.contains('dark'));

        await expect.poll(dark).toBe(colorScheme === 'dark');

        await page.evaluate(() => document.fonts.ready);

        await page.screenshot({
          path: join(directory, `${state}-${locale}-390x844-${colorScheme}.png`),
          animations: 'disabled',
        });
      }
    };

    await expect(disclosure).toBeVisible();

    await expect(panel.locator('details')).not.toHaveAttribute('open', '');

    await panel.scrollIntoViewIfNeeded();

    await capture('activity-collapsed');

    await disclosure.click();

    await expect(panel.getByRole('listitem')).toHaveCount(4);

    await panel.scrollIntoViewIfNeeded();

    await capture('activity-open');

    await movementLink.click();

    const revisions = page.locator('details').filter({ has: page.getByText(copy.revisions, { exact: true }) });

    await revisions.locator('summary').click();

    await expect(revisions.getByText(copy.mark, { exact: true })).toHaveCount(2);

    await revisions.scrollIntoViewIfNeeded();

    await capture('movement-marked');
  }
}

async function initializePersonalRuntime(local: RuntimeFixture, legacyRecovery: boolean) {
  const recoveryFile = join(local.directory, 'recovery.txt');
  const init = local.command(legacyRecovery ? ['init', '--recovery', recoveryFile] : ['init']);

  try {
    await init.respond('New vault PIN: ', pin);

    await init.respond('Confirm new vault PIN: ', pin);

    const prompt = legacyRecovery
      ? 'Type saved once the recovery key is safe: '
      : 'Type saved once you’ve saved all 12 words: ';

    await init.respond(prompt, 'saved');

    await init.success();

    const output = init.output();

    expect(output.includes(pin), 'The CLI must keep the PIN hidden').toBe(false);

    if (!legacyRecovery) {
      await expectEncryptedRuntimeRecovery(local, output);
    }
  } finally {
    init.child.kill();
  }
}

async function protectionNotice(snapshot: string) {
  const contents = await readFile(snapshot, 'utf8');
  const { pinWrapping } = z.object({ pinWrapping: z.enum(['pin-only-v1', 'keychain-v2']) }).parse(JSON.parse(contents));

  if (process.platform === 'linux') {
    expect(pinWrapping).toBe('pin-only-v1');
  }

  return pinWrapping === 'keychain-v2' ? 'Your OS keychain protects your vault PIN.' : pinOnlyWarning;
}

test(
  'the runtime initializes its signed vault, bootstraps once, and pairs a browser that reads the ledger',
  { tag: '@runtime' },
  async ({ page, baseURL, runtime }) => {
    test.slow();

    const activityReads: { after: number | null; through: { cursor: number } }[] = [];

    page.on('request', (request) => {
      if (!new URL(request.url()).pathname.endsWith('/sync/activity')) {
        return;
      }

      const { after, through } = request.postDataJSON() as (typeof activityReads)[number];

      activityReads.push({ after, through: { cursor: through.cursor } });
    });

    const local = await runtime(baseURL!, { publishedBundle: publishedActivityBundle });
    const account = 'Synthetic runtime checking';
    const movement = 'Synthetic runtime books';

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    const email = await signup(page);

    await approveRuntimeAccount(page, local, email);

    await initializePersonalRuntime(local, Boolean(publishedActivityBundle));

    const plan = join(local.directory, 'plan.json');

    await writeFile(
      plan,
      JSON.stringify({
        accounts: [{ name: account, currency: 'MXN', openingMinor: '10000' }],
        transactions: [{ account, kind: 'expense', date: '2026-10-20', amountMinor: '2450', note: movement }],
        budgets: [],
      }),
      { mode: 0o600 },
    );

    for (const expected of ['Plan applied.', 'Plan already applied.']) {
      const bootstrap = local.command(['bootstrap', '--plan', plan]);

      try {
        await bootstrap.respond('Apply this plan? [y/N] ', 'y');

        await bootstrap.success();

        expect(bootstrap.output()).toContain(expected);
      } finally {
        bootstrap.child.kill();
      }
    }

    await waitForRequestWindow(45);

    await page.goto('/app/en/vault');

    await page.getByRole('button', { name: /^Personal vault/ }).click();

    await page.getByRole('link', { name: 'Link a device', exact: true }).click();

    await page.getByLabel('Your PIN', { exact: true }).fill('048261');

    await page.getByLabel('Repeat your PIN', { exact: true }).fill('048261');

    await page.getByRole('button', { name: 'Request to link with a PIN', exact: true }).click();

    const code = page.getByRole('status', { name: /^Pairing code, / });

    await expect(code).toHaveText(/^\d{4} \d{4}$/, { timeout: 20_000 });

    const review = await page
      .getByRole('link', { name: 'Review link for the other device', exact: true })
      .getAttribute('href');
    const requestId = new URL(review!, baseURL).searchParams.get('requestId');
    const pair = local.command(['pair', '--request', requestId!]);

    try {
      const pairingCode = await code.innerText();

      await pair.respond('Browser pairing code: ', pairingCode);

      await pair.respond('Approve browser pairing request', 'y');

      await pair.success();
    } finally {
      pair.child.kill();
    }

    await page.getByRole('link', { name: 'Unlock your vault', exact: true }).click({ timeout: 45_000 });

    await waitForRequestWindow(18);

    await completeVaultPull(page, () => openPersonal(page).click());

    await personalTopic(page, 'accounts');

    const accounts = page.locator('app-personal-accounts').getByRole('region', { name: 'Accounts', exact: true });
    const movements = page.getByRole('region', { name: 'Movements', exact: true });

    await expect(accounts.getByRole('link', { name: new RegExp(account) })).toContainText('$75.50');

    await personalTopic(page, 'movements');

    await expect(movements.locator('[data-movement-row]').filter({ hasText: movement })).toHaveCount(1);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await waitForRequestWindow(32);

    const listed = await local.execute(['accounts', 'list', '--json']);
    const { data } = JSON.parse(listed.stdout) as { data: { accounts: { id: string }[] } };
    const transactionRequestId = crypto.randomUUID();
    const note = 'Synthetic daily transaction';
    const args = [
      'tx',
      'add',
      '--json',
      '--request-id',
      transactionRequestId,
      '--kind',
      'expense',
      '--account',
      data.accounts[0].id,
      '--amount-minor',
      '500',
      '--date',
      '2026-10-21',
      '--note',
      note,
    ];

    const added = await completeVaultPull(page, () => local.execute(args, { timeout: 15_000 }));
    const receipt = JSON.parse(added.stdout) as { status: string; data: { results: { movementId: string }[] } };

    expect(receipt.status).toBe('applied');

    await expect(local.execute(args, { timeout: 15_000 })).resolves.toMatchObject({
      stdout: added.stdout,
    });

    await personalTopic(page, 'accounts');

    await expect(accounts.getByRole('link', { name: new RegExp(account) })).toContainText('$70.50');

    await personalTopic(page, 'movements');

    const posted = movements.locator('[data-movement-row]').filter({ hasText: note });

    await expect(posted).toHaveCount(1);

    const activity = page.locator('app-personal-activity-panel');
    const disclosure = activity.getByText('AI assistant activity', { exact: true });

    await expect(activity.locator('details')).not.toHaveAttribute('open', '');

    expect(activityReads).toHaveLength(0);

    await posted.getByRole('link').click();

    const mark = page.getByText('Saved with your AI assistant', { exact: true });
    const revisions = page.locator('details').filter({ hasText: 'Revision history' });

    await expect(mark).toHaveCount(0);

    await expect(page).toHaveURL(/\/personal\/movements\/detail#[^?]+$/);

    expect(activityReads).toHaveLength(0);

    await personalTopic(page, 'movements');

    await disclosure.click();

    await expect(activity.getByRole('listitem')).toHaveCount(2);

    await expect(activity.getByRole('listitem').first().getByText(`Added ${note}, $5`, { exact: true })).toBeVisible();

    await expect(activity.getByText('Unnamed device')).toHaveCount(0);

    expect(activityReads).toMatchObject([{ after: null }]);

    await posted.getByRole('link').click();

    await revisions.getByText('Revision history', { exact: true }).click();

    await expect(mark).toBeVisible();

    const movementId = receipt.data.results[0].movementId;

    await expect(
      local.execute(['tx', 'void', '--id', movementId, '--json'], {
        timeout: 15_000,
      }),
    ).rejects.toMatchObject({ stdout: expect.stringContaining('"error":"terminal_required"') });

    await personalTopic(page, 'accounts');

    await expect(accounts.getByRole('link', { name: new RegExp(account) })).toContainText('$70.50');

    await waitForRequestWindow(16);

    const voided = local.command(['tx', 'void', '--id', movementId]);

    try {
      await completeVaultPull(page, async () => {
        await voided.respond('Apply this plan? [y/N] ', 'y');

        await voided.success();
      });

      expect(voided.output()).toContain('Void transaction');
    } finally {
      voided.child.kill();
    }

    await expect(accounts.getByRole('link', { name: new RegExp(account) })).toContainText('$75.50');

    await personalTopic(page, 'movements');

    await expect(posted).toContainText(/\bVoid\b/);

    await expect(activity.locator('details')).not.toHaveAttribute('open', '');

    await disclosure.click();

    await expect(activity.getByRole('listitem').first().getByText(`Voided ${note}, $5`, { exact: true })).toBeVisible();

    expect(activityReads).toMatchObject([
      { after: null },
      { after: activityReads[0].through.cursor },
      { after: activityReads[0].through.cursor },
    ]);
    expect(activityReads[1].through).toEqual(activityReads[0].through);
    expect(activityReads[2].through.cursor).toBeGreaterThan(activityReads[1].through.cursor);

    await posted.getByRole('link').click();

    await revisions.getByText('Revision history', { exact: true }).click();

    await expect(revisions.getByText('Saved with your AI assistant', { exact: true })).toHaveCount(2);

    const batch = join(local.directory, 'import-batch.json');
    const exportPath = join(local.directory, 'import-review.json');
    const importedNote = 'Synthetic imported books';
    const row: ImportRow = {
      source: { format: 'csv', row: 2, reference: 'synthetic-books' },
      kind: 'expense',
      date: '2026-10-22',
      currency: 'MXN',
      amountMinor: '725',
      note: importedNote,
      category: 'Books',
      needsReview: false,
    };

    const refund: ImportRow = {
      ...row,
      kind: 'income',
      source: { ...row.source, row: 4 },
      note: 'Synthetic book refund',
    };
    const runtimeRows = [row, { ...row, source: { ...row.source, row: 3 } }, refund];
    const statement = join(local.directory, 'runtime-statement.csv');
    const accountId = data.accounts[0].id;
    const input = await writeRuntimeCsv(statement, accountId, runtimeRows);

    await writeFile(batch, JSON.stringify(input), { mode: 0o600 });

    await waitForRequestWindow(27);

    const decline = local.command(['import', '--batch', batch]);

    try {
      await decline.respond('Group 1, row 1. Select 1-2 or q to cancel. ', 'q');

      await decline.success();

      expect(decline.output()).toContain('Plan declined.');
    } finally {
      decline.child.kill();
    }

    const prepare = ['import', '--batch', batch, '--plan-out', exportPath, '--json'];

    await expect(local.execute(prepare, { timeout: 15_000 })).resolves.toMatchObject({
      stdout: expect.stringContaining('"status":"exported"'),
    });

    await expect(movements.locator('[data-movement-row]').filter({ hasText: importedNote })).toHaveCount(0);

    const apply = local.command(['apply', '--plan', exportPath]);

    try {
      await completeVaultPull(page, async () => {
        await apply.respond('Group 1, row 1. Select 1-2 or q to cancel. ', '1');

        await apply.respond('Group 1, row 2. Select 1-2 or q to cancel. ', '2');

        await apply.respond('Apply this plan? [y/N] ', 'y');

        await apply.success();
      });

      expect(apply.output()).toContain('Post 2 · Link 0 · Skip 1');
      expect(apply.output()).toMatch(/SHA-256 [a-f0-9]{64}/);
      expect(apply.output()).toContain('Import applied.');
    } finally {
      apply.child.kill();
    }

    await personalTopic(page, 'accounts');

    await expect(accounts.getByRole('link', { name: new RegExp(account) })).toContainText('$75.50');

    await personalTopic(page, 'movements');

    await expect(movements.locator('[data-movement-row]').filter({ hasText: importedNote })).toHaveCount(1);

    await expect(movements.locator('[data-movement-row]').filter({ hasText: refund.note })).toHaveCount(1);

    await expect(local.execute(prepare, { timeout: 15_000 })).resolves.toMatchObject({
      stdout: '{"status":"already_applied"}\n',
    });

    await expectPairedImportReplay(page, local, statement, { id: accountId, name: account }, runtimeRows.length);

    await personalTopic(page, 'movements');

    await disclosure.click();

    await expect(activity.getByRole('listitem')).toHaveCount(4);

    await capturePersonalActivity(page, note);
  },
);

test(
  'the runtime joins a browser vault, unlocks its ledger and drops keys after revocation',
  { tag: ['@runtime', '@vault-status'] },
  async ({ page, baseURL, runtime }) => {
    test.slow();

    const local = await runtime(baseURL!);

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    const email = await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    await publishLedgerAccount(page, 'Synthetic browser checking');

    await personalTopic(page, 'movements');

    await expect(page.getByRole('heading', { name: 'Movements', exact: true })).toBeVisible();

    await expect(page.locator('app-personal-activity-panel details')).toHaveCount(0);

    // A new runtime must import the browser's signed checkpoint before reading the ledger.
    await compactBrowserLedger(page);

    const review = await page.context().newPage();

    try {
      await approveRuntimeAccount(review, local, email);
    } finally {
      await review.close();
    }

    await waitForRequestWindow(42);

    await joinRuntimeVault(page, local, pin, '048261');

    const protection = await protectionNotice(join(local.directory, 'vault.json'));

    await waitForRequestWindow(24);

    await page.getByRole('link', { name: 'Back to your vault', exact: true }).click();

    const devices = page.getByRole('link', { name: 'Devices', exact: true });

    await expect(devices).toBeVisible({ timeout: 15_000 });

    await expect(local.status()).resolves.toMatchObject({
      stdout: `Vault unlocked. 1 accounts, 0 transactions, 0 budgets.\n${protection}\n`,
    });

    await local.execute(['lock']);

    await expect(local.status()).resolves.toMatchObject({ stdout: `Vault locked.\n${protection}\n` });

    await local.restart();

    const unlock = local.command(['unlock', '--for', '1m']);

    try {
      await unlock.respond('Vault PIN: ', pin);

      await unlock.success();

      expect(unlock.output()).not.toContain(pin);
    } finally {
      unlock.child.kill();
    }

    await expect(local.status()).resolves.toMatchObject({
      stdout: `Vault unlocked. 1 accounts, 0 transactions, 0 budgets.\n${protection}\n`,
    });

    await waitForRequestWindow(14);

    await devices.click();

    await page.getByRole('button', { name: /^Another device .+ Remove$/ }).click();

    await page
      .getByRole('dialog', { name: 'Why remove this device?', exact: true })
      .getByRole('button', { name: 'I no longer use it', exact: true })
      .click();

    await expect
      .poll(async () => {
        const state = await readFile(join(local.directory, 'vault.json'), 'utf8');

        return JSON.parse(state) as unknown;
      })
      .toMatchObject({ revoked: true, keys: {}, units: {} });

    await expect(local.status()).rejects.toMatchObject({ stdout: 'Vault revoked.\n' });
  },
);

async function inspectHouseholdSnapshot(snapshot: string) {
  const contents = await readFile(snapshot, 'utf8');
  const state = JSON.parse(contents) as {
    revoked: boolean;
    pin: { generation: number; cursor: number };
    objects: Record<string, unknown>;
    keys: Record<string, { envelope: { context: { key: { domain: string; generation: number } } } }>;
  };

  return {
    revoked: state.revoked,
    generation: state.pin.generation,
    pulledLedger: state.pin.cursor > 0 && Object.hasOwn(state.objects, householdLedgerObjectId),
    generations: Object.values(state.keys)
      .map(({ envelope }) => envelope.context.key)
      .filter(({ domain }) => domain === 'private-resources')
      .map(({ generation }) => generation)
      .sort(),
  };
}

test(
  'a Household member links their own runtime, pulls pre-rotation history and loses access on removal',
  { tag: ['@runtime', '@household', '@vault-status'] },
  async ({ page: owner, browser, baseURL, runtime }) => {
    // Setup, enrollment and rotation can consume separate gateway request windows.
    test.setTimeout(360_000);
    const local = await runtimeWithPushInterruption(runtime, baseURL!);
    const memberContext = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });
    const guestContext = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      const member = await memberContext.newPage();
      const guest = await guestContext.newPage();
      const freshRequestWindow = async () => {
        await waitForRequestWindow(24);

        await Promise.all(
          [owner, guest, member].map((client) => client.context().setExtraHTTPHeaders(authClientHeaders())),
        );
      };

      await signup(owner);

      const email = await signup(member);
      const guestEmail = await signup(guest);

      await owner.goto('/app/en/personal');

      await setupPersonalVault(owner, 'pin');

      await owner
        .getByRole('navigation', { name: 'Primary navigation' })
        .getByRole('link', { name: 'Household' })
        .click();

      await createHousehold(owner);

      await addExpense(owner, 'Synthetic expense before rotation');

      await freshRequestWindow();

      await confirmHouseholdAccount(member, email, '/home');

      await continueAfterSignup(member);

      await joinHousehold(owner, member, email, 'Synthetic runtime member');

      await waitForRequestWindow(24);

      await householdSettings(member, 'Household backup');

      await member.getByRole('button', { name: 'Set up household backup' }).click();

      await member.getByLabel('Household PIN', { exact: true }).fill(localPin);

      await member.getByRole('button', { name: 'Set up backup', exact: true }).click();

      await saveRecoveryWords(member);

      await expect(member.getByRole('button', { name: 'Replace this backup', exact: true })).toBeVisible(householdSync);

      await householdHome(member);

      await freshRequestWindow();

      await expect(vaultSync(owner)).toHaveText('Your data is synced', householdSync);

      await joinHousehold(owner, guest, guestEmail, 'Synthetic temporary member');

      // The recovery prompt can appear while the owner is still reconciling the new writer generation.
      const rotatedPull = owner.waitForResponse((response) => {
        if (!response.url().endsWith('/sync/pull') || !response.ok()) {
          return false;
        }

        const pull = syncReadSchema.safeParse(response.request().postDataJSON());

        return pull.success && pull.data.writerState === true && pull.data.authorization?.key.generation === 2;
      }, householdSync);

      await Promise.all([rotatedPull, removeHouseholdMember(owner, 'Synthetic temporary member')]);

      await expect(vaultSync(owner)).toHaveText('Your data is synced', householdSync);

      await addExpense(owner, 'Synthetic expense after rotation');

      await expect(member.getByText('Synthetic expense after rotation')).toBeVisible(householdSync);

      await freshRequestWindow();

      const listing = await member.request.get('/api/vault/workspaces');

      expect(listing.ok(), `Member vault directory returned HTTP ${listing.status()}`).toBe(true);

      const workspaces: unknown = await listing.json();
      const workspace = exampleVaultWorkspacePageSchema.parse(workspaces).items.find(({ kind }) => kind === 'family')!;

      expect(workspace.owner).toBe(false);
      const scope = `/api/vault/tenants/${workspace.tenantId}/scopes/${workspace.scopeId}/domains/private-resources`;
      const roster = await member.request.get(`${scope}/devices`);

      expect(roster.ok(), `Household device roster returned HTTP ${roster.status()}`).toBe(true);

      const current: unknown = await roster.json();

      expect(rosterSchema.parse(current)).toMatchObject({
        phase: 'ready',
        history: [1],
        key: { generation: 2 },
      });

      const approval = await memberContext.newPage();

      try {
        await approveRuntimeAccount(approval, local, email);
      } finally {
        await approval.close();
      }

      // The runtime and the browser approving it share the account's request limit.
      await waitForRequestWindow(40);

      const link = local.command(['household', 'link', '--scope', workspace.scopeId]);

      try {
        await link.respond('New household vault PIN: ', pin);

        await link.respond('Confirm new household vault PIN: ', pin);

        await expect.poll(() => /^Approve at: .+$/m.test(link.output()), { timeout: 20_000 }).toBe(true);

        const url = new URL(/^Approve at: (.+)$/m.exec(link.output())![1]);
        const code = /^Vault pairing code: (\d{8})$/m.exec(link.output())![1];

        const formerVault = new URL(baseURL!);

        formerVault.hostname = 'vault.nive.localhost';
        expect(url.origin).toBe(formerVault.origin);
        expect(url.pathname).toBe('/en/vault/pairing');
        expect(url.searchParams.get('scopeId')).toBe(workspace.scopeId);
        expect(url.searchParams.get('kind')).toBe('family');
        expect(url.href.includes(code)).toBe(false);

        await member.goto(url.href);

        await expect(member.getByRole('heading', { name: 'Link a device', exact: true })).toBeVisible();

        await expect(member.getByText('Unlock your vault on this device before approving another.')).toBeVisible();

        await member.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

        await openHousehold(member, localPin);

        await member.getByRole('link', { name: 'Review request', exact: true }).click();

        expect(new URL(member.url()).searchParams.get('requestId')).toBe(url.searchParams.get('requestId'));

        await member.getByLabel('Pairing code', { exact: true }).fill(code);

        await member.getByLabel('Your PIN', { exact: true }).fill(localPin);

        await member.getByRole('button', { name: 'Approve this device', exact: true }).click();

        await expect(member.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible(householdSync);

        await link.success();
      } finally {
        link.child.kill();
      }

      const snapshot = join(local.directory, `household-${workspace.scopeId}.json`);
      const inspect = () => inspectHouseholdSnapshot(snapshot);
      const householdStatus = () =>
        local.execute(['household', 'status', '--scope', workspace.scopeId], {
          timeout: 15_000,
        });

      const linked = await inspect();
      const protection = await protectionNotice(snapshot);

      expect(linked).toEqual({ revoked: false, generation: 2, pulledLedger: true, generations: [1, 2] });

      await expect(householdStatus()).resolves.toMatchObject({ stdout: `Household vault unlocked.\n${protection}\n` });

      const date = await owner.evaluate(() => {
        const now = new Date();

        return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
      });
      const household = (...args: string[]) =>
        local.execute(['household', ...args, '--scope', workspace.scopeId, '--json'], {
          timeout: 15_000,
        });
      const readMonth = async () => {
        const { stdout } = await household('month', '--month', date.slice(0, 7));

        return JSON.parse(stdout) as {
          data: {
            totals: { members: { id: string; name: string; active: boolean }[] };
            expenses: { id: string; payerId: string }[];
          };
        };
      };

      await waitForRequestWindow(28);

      const { data } = await readMonth();
      const participant = data.totals.members.find(({ name }) => name === 'Synthetic runtime member');

      expect(participant).toMatchObject({ active: true });
      expect(data.expenses.some(({ payerId }) => payerId === participant!.id)).toBe(false);

      const expenseId = crypto.randomUUID();
      const entry = 'Synthetic expense from the household runtime';
      const args = [
        'expense',
        'add',
        '--id',
        expenseId,
        '--payer',
        participant!.id,
        '--date',
        date,
        '--amount-minor',
        '725',
        '--description',
        entry,
      ];
      const interruption = join(local.directory, interruptRuntimePushFile);

      await writeFile(interruption, '', { mode: 0o600 });

      await expect(household(...args)).rejects.toMatchObject({
        stdout: expect.not.stringContaining('"status":"applied"'),
      });

      const interrupted = await readFile(snapshot, 'utf8');

      expect(JSON.parse(interrupted)).toMatchObject({
        outbox: { write: { protocol: 2, householdBlocks: true }, seen: false },
      });

      const retried = await readMonth();

      expect(retried.data.expenses.filter(({ id }) => id === expenseId)).toEqual([
        expect.objectContaining({ description: entry, payerId: participant!.id, amountMinor: '725' }),
      ]);

      const reconciled = await readFile(snapshot, 'utf8');

      expect(JSON.parse(reconciled)).not.toHaveProperty('outbox');

      const { stdout } = await household(...args);

      expect(JSON.parse(stdout)).toEqual({ status: 'applied', data: { entryIds: [expenseId] } });

      await expect(readFile(interruption, 'utf8')).resolves.toBe('lost\nretried and accepted once\n');

      await unlink(interruption);

      const row = owner.getByRole('listitem').filter({ hasText: entry });
      const viewAll = owner.getByRole('link', { name: 'View all', exact: true });

      await viewAll.click();

      await expect(row).toHaveCount(1, householdSync);

      await expect(row).toContainText('Synthetic runtime member');

      const fromWeb = 'Synthetic web expense after the runtime write';

      await addExpense(owner, fromWeb, 'Synthetic runtime member');

      await expect
        .poll(async () => {
          const result = await readMonth();

          return result.data.expenses;
        }, householdSync)
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: expenseId, description: entry, payerId: participant!.id }),
            expect.objectContaining({ description: fromWeb, payerId: participant!.id }),
          ]),
        );

      await waitForRequestWindow(22);

      const review = local.command(['household', 'expense', 'void', '--id', expenseId, '--scope', workspace.scopeId]);

      try {
        await review.respond('Apply this plan? [y/N] ', 'n');

        await review.success();

        expect(review.output()).toContain('Plan declined.');
        expect(review.output()).toContain(entry);
      } finally {
        review.child.kill();
      }

      await viewAll.click();

      await row.getByRole('link').click();

      const expenseOptions = await openMoreOptions(owner);

      await expect(expenseOptions.getByRole('button', { name: 'Void transaction', exact: true })).toBeVisible();

      await owner.keyboard.press('Escape');

      await householdHome(owner);

      await local.execute(['household', 'lock']);

      await expect(householdStatus()).resolves.toMatchObject({ stdout: `Household vault locked.\n${protection}\n` });

      const unlock = local.command(['household', 'unlock', '--for', '5m']);

      try {
        await unlock.respond('Household vault PIN: ', pin);

        await unlock.success();
      } finally {
        unlock.child.kill();
      }

      await freshRequestWindow();

      await joinHousehold(owner, guest, guestEmail, 'Synthetic rejoined member');

      await freshRequestWindow();

      await removeHouseholdMember(owner, 'Synthetic rejoined member');

      await expect.poll(inspect, householdSync).toMatchObject({ generation: 3, revoked: false, pulledLedger: true });

      await expect(householdStatus()).resolves.toMatchObject({ stdout: `Household vault unlocked.\n${protection}\n` });

      await expect(readMonth()).resolves.toHaveProperty('data.expenses');

      await freshRequestWindow();

      await removeHouseholdMember(owner, 'Synthetic runtime member');

      await expect.poll(inspect, householdSync).toMatchObject({ revoked: true, pulledLedger: false, generations: [] });

      await expect(householdStatus()).rejects.toMatchObject({ stdout: 'Household vault revoked.\n' });

      await expect(household('month')).rejects.toMatchObject({ stdout: expect.stringContaining('"error":"revoked"') });
    } finally {
      await Promise.all([memberContext.close(), guestContext.close()]);
    }
  },
);
