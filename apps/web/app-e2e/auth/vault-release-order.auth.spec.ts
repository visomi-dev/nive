import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Page, Request } from '@playwright/test';
import { vaultProductHeader, vaultProductProtocol } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import {
  createLedgerAccount,
  ledgerAccount,
  lockPersonalVault,
  openPersonalVaultDetails,
  personalTopic,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';
import { approveRuntimeAccount, joinRuntimeVault, type RuntimeFixture } from './support/runtime';
import { reserveNiveVault, vaultEvidence } from './support/vault-products';
import { makeVault } from './support/vault-recovery';

const pin = '048261';
const runtimePin = '208146';
const accountName = 'Synthetic release-order balance';
const cliName = 'Synthetic release-order renamed balance';
const publishedBundle = process.env['E2E_RELEASE_PUBLISHED_BUNDLE'];
const openRequestBaseline = process.env['E2E_RELEASE_OPEN_REQUEST_BASELINE'];

async function unlockRuntime(local: RuntimeFixture) {
  await local.execute(['lock']);

  const unlock = local.command(['unlock']);

  try {
    await unlock.respond('Vault PIN: ', runtimePin);

    await unlock.success();
  } finally {
    unlock.child.kill();
  }
}

async function editWithRuntime(local: RuntimeFixture) {
  const listed = await local.execute(['accounts', 'list', '--json']);
  const {
    data: { accounts },
  } = z
    .object({ data: z.object({ accounts: z.array(z.object({ id: z.uuid(), name: z.string() })) }) })
    .parse(JSON.parse(listed.stdout));
  const entry = accounts.find(({ name }) => name === accountName);

  expect(entry).toBeDefined();

  await local.execute(['accounts', 'rename', '--account', entry!.id, '--name', cliName]);

  await local.execute([
    'tx',
    'add',
    '--account',
    entry!.id,
    '--kind',
    'expense',
    '--amount-minor',
    '2450',
    '--date',
    '2026-10-20',
    '--note',
    'Synthetic release-order books',
    '--category',
    'Books',
  ]);

  const movement = await local.execute(['tx', 'list', '--category', 'Books', '--month', '2026-10']);

  expect(movement.stdout).toContain('Synthetic release-order books');
}

async function swapApi(page: Page) {
  if (!process.env['E2E_ORIGIN_WEB_ENTRY'] || !process.env['E2E_ORIGIN_API_ENTRY']) {
    return;
  }

  const state = await readFile(join(process.env['E2E_TELEMETRY_DIR']!, 'gateway-owner.json'), 'utf8');
  const { pid } = z.object({ pid: z.int().positive() }).parse(JSON.parse(state));
  const trace = 'Synthetic original document';

  await page.evaluate((value) => (document.documentElement.dataset['originalDocument'] = value), trace);

  process.kill(pid, 'SIGHUP');

  await expect
    .poll(async () => {
      const response = await page.request
        .get('/api/vault/policy', { headers: { [vaultProductHeader]: vaultProductProtocol } })
        .catch(() => undefined);

      const profile = await (response?.ok() ? response.json() : undefined);

      return profile !== undefined && !Object.hasOwn(profile, 'policy');
    })
    .toBe(true);

  await expect(page.locator('html')).toHaveAttribute('data-original-document', trace);
}

test(
  'the browser and runtime preserve a legacy vault across release order',
  {
    tag: ['@vault-setup', '@vault-unlock', '@runtime', '@personal', '@sync'],
  },
  async ({ page, baseURL, runtime }) => {
    test.slow();

    const local = await runtime(baseURL!, { publishedBundle });

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    const email = await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await createLedgerAccount(page, accountName);

    const approval = await page.context().newPage();

    try {
      await approveRuntimeAccount(approval, local, email);
    } finally {
      await approval.close();
    }

    await openPersonalVaultDetails(page);

    await page.getByRole('link', { name: 'Link a device', exact: true }).click();

    await joinRuntimeVault(page, local, runtimePin, pin, { fromOpenVault: true });

    await waitForRequestWindow(25);

    await unlockRuntime(local);

    await editWithRuntime(local);

    await page.getByRole('link', { name: 'Back to your vault', exact: true }).click();

    await page.getByRole('link', { name: 'Open personal finances', exact: true }).click();

    await swapApi(page);

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, cliName)).toBeVisible();

    await createLedgerAccount(page, 'Synthetic browser edit after runtime');

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await lockPersonalVault(page);

    await page.reload();

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(ledgerAccount(page, 'Synthetic browser edit after runtime')).toBeVisible();
  },
);

if (publishedBundle) {
  test(
    'the published runtime leaves Nive vaults alone on Nive-only and mixed accounts',
    { tag: ['@runtime', '@vault-setup', '@pairing'] },
    async ({ page, baseURL, runtime }) => {
      test.slow();

      const local = await runtime(baseURL!, { publishedBundle });

      await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      const email = await signup(page);
      const nive = await reserveNiveVault(email);

      await makeVault(page, 'Continue vault setup');

      await approveRuntimeAccount(page, local, email);

      await waitForRequestWindow(30);

      const original = await vaultEvidence(nive.scopeId);
      const joinVault = local.command(['join']);

      try {
        await joinVault.respond('New vault PIN: ', runtimePin);

        await joinVault.respond('Confirm new vault PIN: ', runtimePin);

        await expect(joinVault.finished).resolves.toEqual([1, null]);

        expect(joinVault.output()).toContain('Update the Nive runtime to open your accounts.');
        expect(joinVault.output()).not.toContain('Approve at:');
      } finally {
        joinVault.child.kill();
      }

      const init = local.command(['init']);

      try {
        await expect(init.finished).resolves.toEqual([1, null]);

        expect(init.output()).toContain('Update the Nive runtime to open your accounts.');
        expect(init.output()).not.toContain('New vault PIN:');
      } finally {
        init.child.kill();
      }

      await expect(vaultEvidence(nive.scopeId)).resolves.toEqual(original);

      await expect(readFile(join(local.directory, 'vault.json'))).rejects.toMatchObject({ code: 'ENOENT' });

      await makeVault(page, 'Create another vault');

      const mixed = await vaultEvidence(nive.scopeId);
      const nextInit = local.command(['init']);

      try {
        await expect(nextInit.finished).resolves.toEqual([1, null]);

        expect(nextInit.output()).toContain('This account already has a vault. Run nive join.');
        expect(nextInit.output()).not.toContain('New vault PIN:');
      } finally {
        nextInit.child.kill();
      }

      await expect(local.execute(['discard-pending-batch'])).rejects.toMatchObject({ code: 1 });

      await expect(vaultEvidence(nive.scopeId)).resolves.toEqual(mixed);

      await expect(readFile(join(local.directory, 'vault.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );
}

async function storedVaultRequests(page: Page) {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await createLedgerAccount(page, accountName);

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  await lockPersonalVault(page);

  const requests = new Map<string, number>();
  const capture = (request: Request) => {
    const { pathname } = new URL(request.url());

    if (!pathname.startsWith('/api/vault/')) {
      return;
    }

    const route = pathname.replaceAll(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi, ':id');
    const operation = `${request.method()} ${route}`;

    requests.set(operation, (requests.get(operation) ?? 0) + 1);
  };

  page.on('request', capture);

  try {
    await page.goto('/app/en/personal/accounts');

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, accountName)).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');
  } finally {
    page.off('request', capture);
  }

  expect([...requests.keys()].some((operation) => operation.endsWith('/product'))).toBe(false);

  return Object.fromEntries([...requests.entries()].sort());
}

if (openRequestBaseline && process.env['E2E_ORIGIN_WEB_ENTRY']) {
  test(
    'reopens a stored vault to measure the original web build’s vault requests',
    { tag: ['@vault-unlock', '@personal', '@sync'] },
    async ({ page }) => {
      test.slow();

      const counts = await storedVaultRequests(page);

      expect(Object.keys(counts)).not.toHaveLength(0);

      await writeFile(openRequestBaseline, JSON.stringify(counts), { mode: 0o600, flag: 'wx' });
    },
  );
} else if (openRequestBaseline) {
  test(
    'reopens a stored vault with the same vault requests as the original web build',
    { tag: ['@vault-unlock', '@personal', '@sync'] },
    async ({ page }) => {
      test.slow();

      const expected = await readFile(openRequestBaseline, 'utf8');
      const counts = await storedVaultRequests(page);

      expect(counts).toEqual(JSON.parse(expected));
    },
  );
}
