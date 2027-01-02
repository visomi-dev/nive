import type { BrowserContext, Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';
import { exampleVaultWorkspacePageSchema } from '@visomi-stack/shared-db';

import { openMoreOptions } from './support/more-options';
import {
  authClientHeaders,
  chooseRecoveryPin,
  clickDuring,
  expect,
  password,
  signup,
  startVaultRecovery,
  test,
  waitForRequestWindow,
} from './support/fixtures';
import { expectStackedActions } from './support/action-layout';
import {
  personalTopic,
  createLedgerAccount,
  ledgerAccount,
  publishLedgerAccount,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';
import {
  addExpense,
  createHousehold,
  householdSync,
  householdHome,
  householdSettings,
  finishColdHouseholdBackup,
  joinHousehold,
  localPin,
  openHousehold,
  removeHouseholdMember,
} from './support/household';
import { householdRemovalEvidence } from './support/household-removal-evidence';

const ownerPersonal = 'Synthetic owner’s personal cash';
const memberPersonal = 'Synthetic member’s personal cash';

async function latestCode(email: string, previous: string): Promise<string> {
  await expect
    .poll(async () => {
      const code = await readMailCode(email);

      return code !== previous;
    })
    .toBe(true);

  return readMailCode(email);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

async function holdRotationKeyWrite(page: Page) {
  await page.evaluate(() => {
    const add = IDBObjectStore.prototype.add;

    IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<typeof add>) {
      const request = add.apply(this, args);

      if (this.name === 'keys') {
        IDBObjectStore.prototype.add = add;

        const transaction = this.transaction;
        const complete = transaction.oncomplete;

        transaction.oncomplete = (event) => {
          // The real transaction committed. Hold its notification to the tab's vault.
          window.addEventListener('test-complete-rotation-key-write', () => complete?.call(transaction, event), {
            once: true,
          });
          document.documentElement.dataset['rotationKeyStored'] = 'true';
        };
      }

      return request;
    };
  });
}

async function leaveMembersDuringRotation(owner: Page, completeDuringClick: boolean) {
  const back = owner.getByRole('link', { name: 'Household settings', exact: true });
  const complete = owner.getByText('Household access updated. Check whether you need new recovery words.');
  const finishRotation = () =>
    owner.evaluate(() => window.dispatchEvent(new Event('test-complete-rotation-key-write')));

  if (completeDuringClick) {
    await clickDuring(back, async () => {
      await finishRotation();

      await expect(complete).toBeVisible();
    });
  } else {
    await back.click();
  }

  await expect(owner).toHaveURL(/\/household\/settings$/);

  await expect(owner.getByRole('heading', { name: 'Household settings', exact: true })).toBeVisible();

  if (!completeDuringClick) {
    await finishRotation();
  }

  await expect(complete).toBeVisible();
}

async function enterRecoveryWords(page: Page, words: string) {
  await page.getByLabel('Your 12 words', { exact: true }).fill(words);

  await page.getByLabel('Your PIN', { exact: true }).fill(localPin);

  await page.getByLabel('Repeat your PIN', { exact: true }).fill(localPin);
}

async function recoverPersonalWhenHouseholdNeedsAFile(
  page: Page,
  pairingUrl: string,
  words: string,
  familyScopeId: string,
) {
  await page.route(`**/scopes/${familyScopeId}/domains/private-resources/recovery-copies`, (route) =>
    route.fulfill({ json: { copies: [] } }),
  );

  await waitForRequestWindow(28);

  await page.goto(pairingUrl);

  await startVaultRecovery(page);

  await chooseRecoveryPin(page);

  await enterRecoveryWords(page, words);

  await page.getByRole('button', { name: 'Recover with a PIN', exact: true }).click();

  await expect(page.getByText('Needs a recovery file or has no backup.', { exact: true })).toBeVisible();

  await page.getByRole('link', { name: 'View my Personal vault', exact: true }).click();

  await expect(page.getByRole('link', { name: 'Open personal finances', exact: true })).toBeVisible();

  await page.getByRole('link', { name: 'Open personal finances', exact: true }).click();

  await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

  await personalTopic(page, 'accounts');

  await expect(ledgerAccount(page, 'Synthetic survivor personal cash')).toBeVisible();
}

for (const [title, completeDuringClick] of [
  ['keeps the owner’s Household open when they go back while a member removal finishes', false],
  ['follows the Household settings link when a member removal completes during the click', true],
] as const) {
  test(title, { tag: ['@household', '@sync'] }, async ({ page: owner, browser, baseURL }) => {
    test.setTimeout(180_000);
    const memberContext = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });
    const committed = deferred<{ status: number; roster: string }>();
    const release = deferred<void>();
    const rotation = '**/domains/private-resources/devices/rotate';

    try {
      const member = await memberContext.newPage();
      const memberName = 'Synthetic departing member';

      await signup(owner);

      const memberEmail = await signup(member);

      await owner.goto('/app/en/personal');

      await setupPersonalVault(owner, 'pin');

      await householdHome(owner);

      await createHousehold(owner);

      await joinHousehold(owner, member, memberEmail, memberName);

      await householdSettings(owner, 'Household members');

      await waitForRequestWindow();

      const row = owner.getByRole('listitem').filter({ hasText: memberName });

      const memberOptions = await openMoreOptions(owner);

      await memberOptions.getByRole('button', { name: 'Remove member' }).click();

      await owner.route(rotation, async (route) => {
        const response = await route.fetch();
        const roster = new URL(route.request().url()).pathname.replace(/\/rotate$/, '');

        committed.resolve({ status: response.status(), roster });

        await release.promise;

        await route.fulfill({ response });
      });

      const remove = owner.getByRole('button', { name: 'Remove from Household' });

      await expectStackedActions([remove, remove.locator('..').getByRole('button', { name: 'Cancel' })]);

      await remove.click();

      const receipt = await committed.promise;

      expect(receipt.status).toBe(200);

      // The roster already reflects the removal while the owner's rotation receipt is still in flight.
      await expect(row).toHaveCount(0, householdSync);

      const rejected = await member.request.get(receipt.roster);

      expect(rejected.status()).toBe(403);

      await holdRotationKeyWrite(owner);

      release.resolve();

      await expect(owner.locator('html')).toHaveAttribute('data-rotation-key-stored', 'true');

      await leaveMembersDuringRotation(owner, completeDuringClick);

      await owner.getByRole('link', { name: 'Household backup', exact: true }).click();

      await expect(owner.getByRole('heading', { name: 'Household backup', exact: true })).toBeVisible();

      await expect(member.getByText('This account doesn’t have access to the backup workspace.')).toBeVisible(
        householdSync,
      );
    } finally {
      release.resolve();

      await owner.unrouteAll({ behavior: 'wait' });

      await memberContext.close();
    }
  });
}

const removalTest = test.extend<{
  removalJourney: {
    owner: Page;
    newContext: () => Promise<BrowserContext>;
    evidence: ReturnType<typeof householdRemovalEvidence>;
  };
}>({
  removalJourney: async ({ page: owner, browser, baseURL }, use, info) => {
    const evidence = householdRemovalEvidence(info);
    const contexts: BrowserContext[] = [];

    try {
      await use({
        owner,
        evidence,
        newContext: async () => {
          const context = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

          contexts.push(context);

          return context;
        },
      });
    } finally {
      try {
        await evidence.attach();
      } finally {
        await Promise.all(contexts.map((context) => context.close()));
      }
    }
  },
});

removalTest(
  'shares Household with two accounts and rotates away a removed member',
  { tag: ['@household', '@personal', '@sync', '@recovery'] },
  async ({ removalJourney: { owner, newContext, evidence } }) => {
    test.setTimeout(360_000);
    const freshContext = await newContext();
    const memberContext = await newContext();
    const survivorContext = await newContext();

    const member = await memberContext.newPage();
    const survivor = await survivorContext.newPage();

    evidence.watch('owner', owner);
    evidence.watch('removed member', member);
    evidence.watch('survivor', survivor);
    evidence.mark('Register accounts and prepare the Personal vaults');

    await signup(owner);

    const memberEmail = await signup(member);
    const survivorEmail = await signup(survivor);

    await survivor.goto('/app/en/personal');

    const words = await setupPersonalVault(survivor, 'pin');

    await publishLedgerAccount(survivor, 'Synthetic survivor personal cash');

    await owner.goto('/app/en/personal');

    await setupPersonalVault(owner, 'pin', '072461');

    await createLedgerAccount(owner, ownerPersonal);

    await expect(vaultSync(owner)).toHaveText('Your data is synced');

    const ownerWorkspaces = await owner.request.get('/api/vault/workspaces');

    evidence.vaultResponse('owner', ownerWorkspaces);

    expect(ownerWorkspaces.ok(), `Owner vault directory returned HTTP ${ownerWorkspaces.status()}`).toBe(true);

    const ownerWorkspacePage: unknown = await ownerWorkspaces.json();
    const originalDirectory = exampleVaultWorkspacePageSchema.parse(ownerWorkspacePage);
    const personal = originalDirectory.items.find(({ kind }) => kind === 'personal')!;

    evidence.mark('Create Household and invite both members');

    await owner
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: 'Household' })
      .click();

    await createHousehold(owner);

    await addExpense(owner, 'Synthetic expense before invitation');

    await owner.context().setExtraHTTPHeaders(authClientHeaders());

    await member.context().setExtraHTTPHeaders(authClientHeaders());

    const invitedName = 'Synthetic invited member';
    let sentLabel = false;

    for (const context of [owner.context(), memberContext]) {
      context.on('request', (request) => {
        const query = new URL(request.url()).searchParams;
        const body = request.postData();

        sentLabel ||= [...query.values()].some((value) => value.includes(invitedName));
        sentLabel ||= Boolean(body?.includes(invitedName));
      });
    }

    await joinHousehold(owner, member, memberEmail, invitedName);

    await owner.context().setExtraHTTPHeaders(authClientHeaders());

    await survivor.context().setExtraHTTPHeaders(authClientHeaders());

    await joinHousehold(owner, survivor, survivorEmail, 'Synthetic survivor');

    await expect(member.getByText('Synthetic expense before invitation')).toBeVisible(householdSync);

    await expect(survivor.getByText('Synthetic expense before invitation')).toBeVisible(householdSync);

    await survivor.context().setExtraHTTPHeaders(authClientHeaders());

    evidence.mark('Set up and reopen the survivor’s backup');

    await householdSettings(survivor, 'Household backup');

    await survivor.getByRole('button', { name: 'Set up household backup' }).click();

    const household = new URL(survivor.url());
    const signupCode = await readMailCode(survivorEmail);

    await survivor.getByRole('link', { name: 'Confirm it’s you', exact: true }).click();

    await survivor.getByLabel('Current password', { exact: true }).fill(password);

    await survivor.getByRole('button', { name: 'Continue', exact: true }).click();

    const verification = await latestCode(survivorEmail, signupCode);

    await survivor.getByLabel('Verification code', { exact: true }).fill(verification);

    await survivor.getByRole('button', { name: 'Verify', exact: true }).click();

    await expect(survivor).toHaveURL(
      (url) =>
        url.origin === household.origin &&
        url.pathname === household.pathname &&
        url.searchParams.get('tenantId') === household.searchParams.get('tenantId') &&
        url.searchParams.get('scopeId') === household.searchParams.get('scopeId') &&
        url.searchParams.get('backup') === 'new',
    );

    await openHousehold(survivor, localPin);

    await expect(survivor.getByLabel('Your 12 words', { exact: true })).toBeVisible({ timeout: 20_000 });

    await expect(survivor).toHaveURL(household.href);

    const resumed = survivor.getByRole('heading', { name: 'Household backup', exact: true });

    await expect(resumed).toBeFocused();

    await expect(resumed).toHaveAttribute('data-navigation-focus', '');

    await expect(resumed).toHaveCSS('outline-style', 'none');

    await survivor.getByRole('button', { name: 'Not now', exact: true }).click();

    await expect(survivor.getByLabel('Your 12 words', { exact: true })).toHaveCount(0);

    await survivor.reload();

    await openHousehold(survivor, localPin);

    const startBackup = survivor.getByRole('button', { name: 'Set up household backup', exact: true });

    await expect(startBackup).toBeVisible({ timeout: 20_000 });

    await expect(survivor.getByLabel('Your 12 words', { exact: true })).toHaveCount(0);

    await startBackup.click();

    await survivor.getByLabel('Your 12 words', { exact: true }).fill(words);

    await survivor.getByLabel('Household PIN', { exact: true }).fill(localPin);

    await waitForRequestWindow(26);

    await survivor.getByRole('button', { name: 'Set up backup', exact: true }).click();

    const replaceHouseholdBackup = survivor.getByRole('button', { name: 'Replace this backup', exact: true });

    await expect(replaceHouseholdBackup).toBeVisible(householdSync);

    await survivor.getByRole('button', { name: 'Lock household vault', exact: true }).click();

    await expect(survivor.getByLabel('Your PIN', { exact: true })).toBeEnabled({ timeout: 20_000 });

    await openHousehold(survivor, localPin);

    await expect(survivor).toHaveURL(household.href);

    await expect(replaceHouseholdBackup).toBeVisible(householdSync);

    await expect(survivor.getByLabel('Your 12 words', { exact: true })).toHaveCount(0);

    await householdHome(survivor);

    evidence.mark('Share an expense and verify the invited member’s Personal vault');

    await waitForRequestWindow(22);

    await addExpense(member, 'Synthetic shared expense', invitedName);

    await householdSettings(owner, 'Household members');

    await expect(owner.getByRole('listitem').getByText(invitedName, { exact: true })).toBeVisible(householdSync);

    expect(sentLabel).toBe(false);

    await householdHome(owner);

    await Promise.all([
      expect(owner.getByText('Synthetic shared expense')).toBeVisible(householdSync),
      expect(survivor.getByText('Synthetic shared expense')).toBeVisible(householdSync),
    ]);

    const memberHousehold = member.url();

    await member
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: 'Personal', exact: true })
      .click();

    await expect(member.getByText(ownerPersonal, { exact: true })).toHaveCount(0);

    await setupPersonalVault(member, 'pin', '071245');

    await createLedgerAccount(member, memberPersonal);

    await expect(ledgerAccount(member, memberPersonal)).toBeVisible();

    await expect(member.getByText(ownerPersonal, { exact: true })).toHaveCount(0);

    const memberWorkspaces = await member.request.get('/api/vault/workspaces');

    evidence.vaultResponse('removed member', memberWorkspaces);

    expect(memberWorkspaces.ok(), `Member vault directory returned HTTP ${memberWorkspaces.status()}`).toBe(true);

    const memberWorkspacePage: unknown = await memberWorkspaces.json();
    const directory = exampleVaultWorkspacePageSchema.parse(memberWorkspacePage);

    expect(directory.items.filter(({ kind }) => kind === 'personal')).toHaveLength(1);
    expect(directory.items.every(({ scopeId }) => scopeId !== personal.scopeId)).toBe(true);

    await member.context().setExtraHTTPHeaders(authClientHeaders());

    await member.goto(memberHousehold);

    await openHousehold(member, localPin);

    await owner.context().setExtraHTTPHeaders(authClientHeaders());

    await waitForRequestWindow(36);

    evidence.mark('Remove the invited member and rotate the Household key');

    await removeHouseholdMember(owner, 'Synthetic invited member');

    evidence.mark('Wait for access denial on the removed member’s device');

    await expect(member.getByText('This account doesn’t have access to the backup workspace.')).toBeVisible(
      householdSync,
    );

    evidence.mark('Wait for the survivor to reconcile and save after rotation');

    await expect(survivor.getByText('Synthetic shared expense')).toBeVisible(householdSync);

    await expect(vaultSync(survivor)).toHaveText('Your data is synced', householdSync);

    await addExpense(survivor, 'Synthetic expense after removal', 'Synthetic survivor');

    await expect(owner.getByText('Synthetic expense after removal')).toBeVisible(householdSync);

    evidence.mark('Open two recovery tabs on the fresh device');
    const fresh = await freshContext.newPage();

    evidence.watch('survivor', fresh, 'first recovery tab');

    // Keep the recently verified account session and start with empty browser vault storage.
    const sessionCookies = await survivorContext.cookies();

    await waitForRequestWindow(28);

    await freshContext.addCookies(sessionCookies);

    await fresh.goto(survivor.url());

    await fresh.getByRole('link', { name: 'Connect with another device', exact: true }).click();

    await startVaultRecovery(fresh);

    await chooseRecoveryPin(fresh);

    const pairingUrl = fresh.url();
    const otherTab = await freshContext.newPage();

    evidence.watch('survivor', otherTab, 'second recovery tab');

    await otherTab.goto(pairingUrl);

    await startVaultRecovery(otherTab);

    await chooseRecoveryPin(otherTab);

    const urls: string[] = [];

    freshContext.on('request', (request) => {
      if (request.url().endsWith('/recovery-copies')) {
        urls.push(request.url());
      }
    });

    evidence.mark('Wait for the server request window');

    await waitForRequestWindow();

    evidence.mark('Read the survivor’s Personal scope before recovery');

    // Hold the actual second-scope approval response after PostgreSQL commits it.
    const survivorDirectory = await survivor.request.get('/api/vault/workspaces');

    evidence.vaultResponse('survivor', survivorDirectory);

    expect(survivorDirectory.ok(), `Survivor vault directory returned HTTP ${survivorDirectory.status()}`).toBe(true);

    const survivorWorkspaces: unknown = await survivorDirectory.json();
    const survivorPersonal = exampleVaultWorkspacePageSchema
      .parse(survivorWorkspaces)
      .items.find(({ kind }) => kind === 'personal')!;
    const personalPath = `/api/vault/tenants/${survivorPersonal.tenantId}/scopes/${survivorPersonal.scopeId}/domains/private-resources`;
    const approvalUrl = `**${personalPath}/devices/approve`;
    const committed = deferred<number>();
    const release = deferred<void>();

    await fresh.route(approvalUrl, async (route) => {
      const response = await route.fetch();

      committed.resolve(response.status());

      await release.promise;

      await route.abort();
    });

    try {
      await enterRecoveryWords(fresh, words);

      evidence.mark('Wait for the first tab’s Personal approval to commit');

      await test.step(
        'Commit Personal recovery approval before interrupting the first tab',
        async () => {
          await fresh.getByRole('button', { name: 'Recover with a PIN', exact: true }).click();

          const approvalStatus = await committed.promise;

          expect(approvalStatus).toBe(200);
        },
        householdSync,
      );

      evidence.mark('Resume the interrupted recovery in the second tab');

      await expect(fresh.getByText('Recovered', { exact: true })).toHaveCount(1, householdSync);

      await expect(fresh.getByRole('link', { name: 'Unlock your vault', exact: true })).toBeVisible();

      await enterRecoveryWords(otherTab, words);

      await otherTab.getByRole('button', { name: 'Recover with a PIN', exact: true }).click();

      // Cancel the response wait from the first tab. The other tab resumes the stored draft.
      await fresh.getByRole('button', { name: 'Cancel', exact: true }).click();

      release.resolve();

      await expect(otherTab.getByText('Recovered', { exact: true })).toHaveCount(2, householdSync);

      await expect(fresh.getByText('Try again later.', { exact: true })).toBeVisible();

      await enterRecoveryWords(fresh, words);

      await fresh.getByRole('button', { name: 'Retry unfinished vaults', exact: true }).click();

      await expect(fresh.getByText('Recovered', { exact: true })).toHaveCount(2, householdSync);

      expect(urls.filter((url) => url.endsWith(`${personalPath}/recovery-copies`))).toHaveLength(2);
      expect(urls).toHaveLength(3);
    } finally {
      release.resolve();
    }

    evidence.mark('Open the recovered Household and check partial recovery');

    await waitForRequestWindow(19);

    await fresh.goto(survivor.url());

    await openHousehold(fresh, localPin);

    await expect(fresh.getByText('Synthetic expense after removal')).toBeVisible(householdSync);

    const family = directory.items.find(({ kind }) => kind === 'family')!;
    const path = `/api/vault/tenants/${family.tenantId}/scopes/${family.scopeId}/domains/private-resources/devices`;

    evidence.mark('Recover Personal with no Household recovery copy');
    const partialContext = await newContext();

    try {
      await partialContext.addCookies(sessionCookies);

      const partial = await partialContext.newPage();

      evidence.watch('survivor', partial, 'partial recovery device');

      await recoverPersonalWhenHouseholdNeedsAFile(partial, pairingUrl, words, family.scopeId);
    } finally {
      await partialContext.close();
    }

    evidence.mark('Verify the removed member still cannot read or reopen Household');
    const deniedClient = authClientHeaders();

    await member.context().setExtraHTTPHeaders(deniedClient);

    const response = await member.request.get(path, { headers: deniedClient });

    evidence.vaultResponse('removed member', response);

    expect(response.status()).toBe(403);

    await Promise.all([
      member.waitForResponse((entry) => new URL(entry.url()).pathname === '/api/vault/workspaces' && entry.ok()),
      member.goto(memberHousehold),
    ]);

    await expect(member.getByText('This account doesn’t have access to the backup workspace.')).toBeVisible();

    await expect(member.getByText('Synthetic expense after removal')).toHaveCount(0);

    evidence.mark('Journey complete');
  },
);

test(
  'finishes deferred Personal and cold Household backup with PIN from Home',
  { tag: ['@household', '@recovery'] },
  async ({ page }) => {
    test.setTimeout(180_000);

    await finishColdHouseholdBackup(page, 'pin');

    await expect(page.getByText('Your Personal and Household backups are ready.', { exact: true })).toBeVisible();

    await expect(page.getByText('Your vault backup is ready to use.', { exact: true })).toHaveCount(0);
  },
);
