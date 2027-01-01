import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Page } from '@playwright/test';
import { vaultProductHeader, vaultProductProtocol } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { authClientHeaders, expect, signup, test, waitForRequestWindow } from './support/fixtures';
import {
  createHousehold,
  householdHome,
  householdSync,
  joinHousehold,
  localPin,
  openHousehold,
  removeHouseholdMember,
} from './support/household';
import { setupPersonalVault } from './support/ledger';
import { approveRuntimeAccount, type RuntimeFixture } from './support/runtime';
import { reserveNiveVault } from './support/vault-products';

const pin = '208146';

async function restartApi(page: Page, current: boolean) {
  const owner = await readFile(join(process.env['E2E_TELEMETRY_DIR']!, 'gateway-owner.json'), 'utf8');
  const { pid } = z.object({ pid: z.int().positive() }).parse(JSON.parse(owner));

  process.kill(pid, 'SIGHUP');

  await expect
    .poll(async () => {
      const response = await page.request.get('/api/vault/policy').catch(() => undefined);

      return response?.ok() && (response.headers()[vaultProductHeader] === vaultProductProtocol) === current;
    })
    .toBe(true);
}

async function linkRuntime(member: Page, local: RuntimeFixture, scopeId: string) {
  const link = local.command(['household', 'link', '--scope', scopeId]);

  try {
    await link.respond('New household vault PIN: ', pin);

    await link.respond('Confirm new household vault PIN: ', pin);

    const url = await link.approvalUrl();
    const code = /^Vault pairing code: (\d{8})$/m.exec(link.output())![1];

    await member.goto(url);

    await member.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

    await openHousehold(member, localPin);

    await member.getByRole('link', { name: 'Review request', exact: true }).click();

    await member.getByLabel('Pairing code', { exact: true }).fill(code);

    await member.getByLabel('Your PIN', { exact: true }).fill(localPin);

    await member.getByRole('button', { name: 'Approve this device', exact: true }).click();

    await expect(member.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible(householdSync);

    await link.success();
  } finally {
    link.child.kill();
  }
}

async function refusedUnlock(local: RuntimeFixture, scopeId: string) {
  const unlock = local.command(['household', 'unlock', '--scope', scopeId]);

  try {
    await unlock.respond('Household vault PIN: ', pin);

    await expect(unlock.finished).resolves.toEqual([1, null]);

    return unlock.output();
  } finally {
    unlock.child.kill();
  }
}

async function verifyRollback(page: Page, local: RuntimeFixture, scopeId: string, snapshot: string, retained: string) {
  if (!process.env['E2E_ORIGIN_API_ENTRY'] || process.env['E2E_RELEASE_ROLLBACK'] !== 'true') {
    return;
  }

  await restartApi(page, false);

  const original = await refusedUnlock(local, scopeId);

  expect(original).toContain('Update the Nive runtime to open your accounts.');

  const afterRollback = await readFile(snapshot, 'utf8');

  expect(afterRollback === retained).toBe(true);

  await restartApi(page, true);
}

test(
  'resets the runtime after a Nive Household member loses access',
  { tag: ['@household', '@runtime'] },
  async ({ page, browser, baseURL, runtime }) => {
    // Approval, Household linking, and removal use separate real account request windows.
    test.setTimeout(360_000);

    const local = await runtime(baseURL!);
    const email = await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    const family = await reserveNiveVault(email, 'family');

    await householdHome(page);

    await createHousehold(page);

    const context = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      const member = await context.newPage();
      const memberEmail = await signup(member);
      const name = 'Synthetic runtime member';

      await waitForRequestWindow(40);

      await joinHousehold(page, member, memberEmail, name);

      const approval = await context.newPage();

      try {
        await approveRuntimeAccount(approval, local, memberEmail);
      } finally {
        await approval.close();
      }

      await waitForRequestWindow(42);

      await linkRuntime(member, local, family.scopeId);

      await local.execute(['household', 'lock', '--scope', family.scopeId]);

      const snapshot = join(local.directory, `household-${family.scopeId}.json`);
      const retained = await readFile(snapshot, 'utf8');

      expect(JSON.parse(retained)).toMatchObject({
        revoked: false,
        enrollment: { binding: { key: { product: 'nive' } } },
      });

      await waitForRequestWindow(35);

      await removeHouseholdMember(page, name);

      await verifyRollback(page, local, family.scopeId, snapshot, retained);

      await refusedUnlock(local, family.scopeId);

      const afterCurrent = await readFile(snapshot, 'utf8');
      const revoked: unknown = JSON.parse(afterCurrent);

      expect(revoked).toMatchObject({ revoked: true, keys: {}, units: {} });
      expect(revoked).not.toHaveProperty('enrollment');

      await expect(local.execute(['household', 'status', '--scope', family.scopeId])).rejects.toMatchObject({
        stdout: 'Household vault revoked.\n',
      });
    } finally {
      await context.close();
    }
  },
);
