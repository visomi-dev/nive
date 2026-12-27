/* eslint-disable playwright/no-skipped-test -- Requires Chromium CDP and an enabled combined cohort. */

import type { Locator, Page } from '@playwright/test';

import {
  button,
  enterEmail,
  enterSignup,
  finishPrfSignup,
  mode,
  signIn,
  verifyEmail,
} from './support/combined-passkey';
import {
  address,
  authClientHeaders,
  expect,
  expectLockedHome,
  logout,
  surfacePath,
  test,
  virtualPasskey,
  waitForRequestWindow,
} from './support/fixtures';
import {
  createHousehold,
  householdHome,
  householdPin,
  householdSettings,
  householdSync,
  openHousehold,
} from './support/household';
import { vaultSync } from './support/ledger';
import { completeShortPin, confirmShortBackup, saveShortPlan, shortSignup } from './support/short-signup';

const ledger = (page: Page) => page.locator('#household-view');
const pin = (page: Page) => page.getByLabel('Your PIN', { exact: true });
const personalPrf = 'nive.vault.prf.personal.v1';
const householdPrf = 'nive.vault.prf.household.v1';
const tags = { tag: ['@household', '@passkeys', '@vault-unlock'] };

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Uses Chromium virtual passkeys');
  // Leave room for one full request-limit window.
  test.setTimeout(150_000);
});

async function observePrfRequests(page: Page, omit?: 'personal' | 'household') {
  const requests: string[][] = [];

  await page.exposeFunction('recordVaultPrfInputs', (inputs: string[]) => requests.push(inputs));

  await page.addInitScript(
    ({ omittedUse }) => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      const decoder = new TextDecoder();

      navigator.credentials.get = async (options) => {
        const evaluation = options?.publicKey?.extensions?.prf?.eval;
        const record = (window as unknown as Window & { recordVaultPrfInputs: (inputs: string[]) => Promise<void> })
          .recordVaultPrfInputs;

        if (options?.publicKey) {
          await record(
            [evaluation?.first, evaluation?.second].flatMap((input) => (input ? [decoder.decode(input)] : [])),
          );
        }

        const candidate = await get(options);
        const credential = candidate as PublicKeyCredential | null;

        if (omittedUse && credential && evaluation?.second) {
          const read = credential.getClientExtensionResults.bind(credential);

          credential.getClientExtensionResults = () => {
            const extensions = read();
            const results = extensions.prf?.results;

            const output = omittedUse === 'personal' ? results?.first : results?.second;

            if (output && results) {
              if (ArrayBuffer.isView(output)) {
                new Uint8Array(output.buffer, output.byteOffset, output.byteLength).fill(0);
              } else {
                new Uint8Array(output).fill(0);
              }

              if (omittedUse === 'personal') {
                results.first = new ArrayBuffer(0);
              } else {
                delete results.second;
              }
            }

            return extensions;
          };
        }

        return credential;
      };
    },
    { omittedUse: omit },
  );

  return requests;
}

async function signup(page: Page, email: string, prf: 'normal' | 'assertion-only' | 'none' = 'normal') {
  await enterSignup(page);

  if (prf === 'assertion-only') {
    await page.evaluate(() => {
      const create = navigator.credentials.create.bind(navigator.credentials);

      navigator.credentials.create = async (options) => {
        const created = await create(options);
        const credential = created as PublicKeyCredential | null;

        if (credential) {
          // Chromium still creates and asserts the real credential.
          credential.getClientExtensionResults = () => ({ prf: { enabled: true } });
        }

        return credential;
      };
    });
  }

  await enterEmail(page, email);

  await verifyEmail(page, email);

  if (prf === 'none') {
    await button(page, 'Use the same passkey').click();

    await expect(page.getByText('Use your passkey to sign in and a PIN to unlock your vault.')).toBeVisible();

    await button(page, 'Use a PIN').click();

    await completeShortPin(page, 'en');
  } else {
    if (prf === 'assertion-only') {
      await expect(button(page, 'Use the same passkey')).toBeVisible();
    }

    await finishPrfSignup(page);
  }

  await button(page, 'See my plan').click();

  if (prf !== 'none') {
    await button(page, 'Use fingerprint or face').click();

    await confirmShortBackup(page, 'en');
  }

  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible(householdSync);
}

async function createPasskeyHousehold(page: Page, name = 'Synthetic owner') {
  await householdHome(page);

  await button(page, 'Create Household').click();

  await button(page, 'Use fingerprint or face').click();

  await page.getByLabel('Display name', { exact: true }).fill(name);

  await page.getByLabel('Household currency').selectOption('MXN');

  await button(page, 'Save household details').click();

  await expectHousehold(page);
}

async function expectHousehold(page: Page) {
  await expect(ledger(page)).toBeVisible(householdSync);

  // Repeated visits can reach the account's per-minute request limit. Sync resumes when that minute ends.
  await expect(vaultSync(page)).toHaveText('Your data is synced', { timeout: 75_000 });
}

async function signOut(page: Page) {
  await page.context().setExtraHTTPHeaders(authClientHeaders());

  await logout(page);
}

async function returnToPersonal(page: Page, reload = false) {
  await signOut(page);

  await signIn(page);

  await expect(page).toHaveURL('/en/home');

  await expect(button(page, 'Add expense')).toBeVisible(householdSync);

  if (!reload) {
    return;
  }

  await page.reload();

  await expect(button(page, 'Add expense')).toBeVisible(householdSync);
}

async function continueIfPrompted(page: Page, ready: Locator) {
  const passkey = button(page, 'Use your passkey');

  await expect(ready.or(passkey).first()).toBeVisible(householdSync);

  const prompted = await passkey.isVisible();

  if (prompted) {
    await passkey.click();
  }
}

async function openPairingWithKind(page: Page, kind: 'personal' | null) {
  const href = await page.getByRole('link', { name: 'Link a device', exact: true }).getAttribute('href');
  const url = new URL(href!, page.url());

  url.searchParams.delete('kind');

  if (kind) {
    url.searchParams.set('kind', kind);
  }

  await navigateWithinVault(page, url.href);

  await expect(page).toHaveURL(url.href);
}

function navigateWithinVault(page: Page, url: string) {
  return page.evaluate((target) => {
    history.pushState(null, '', target);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, url);
}

async function storedHouseholdUses(page: Page, scopeId: string) {
  return page.evaluate(async (resourceId) => {
    const databases = await indexedDB.databases();
    const vaults = databases.filter(({ name }) => name?.startsWith('visomi-vault:'));
    const readKeys = async (name: string) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });

      try {
        const keys = await new Promise<
          {
            envelope: {
              context: {
                method: string;
                use?: string;
                deviceId: string;
                key: { domain: string; scope: { resourceId: string } };
              };
            };
          }[]
        >((resolve, reject) => {
          const request = database.transaction('keys').objectStore('keys').getAll();

          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });

        return keys;
      } finally {
        database.close();
      }
    };
    const keys = await Promise.all(vaults.map(({ name }) => readKeys(name!)));
    const contexts = keys
      .flat()
      .map(({ envelope }) => envelope.context)
      .filter(({ method }) => method === 'passkey-prf');
    const resource = contexts.find(
      ({ key }) => key.domain === 'private-resources' && key.scope.resourceId === resourceId,
    );
    const custody = contexts.find(
      ({ deviceId, key }) => deviceId === resource?.deviceId && key.domain === 'device-custody',
    );

    return { resource: resource?.use, custody: custody?.use };
  }, scopeId);
}

test(
  'opens Household after ordinary passkey sign-in and offers a retry when membership verification fails',
  tags,
  async ({ page }) => {
    const journey = await shortSignup(page, 'passkey', 'en', false);

    await saveShortPlan(page, journey);

    await createPasskeyHousehold(page);

    await signOut(page);

    await signIn(page, '/vault');

    await householdHome(page);

    await expectHousehold(page);

    const devices = '**/domains/private-resources/devices';
    let verifications = 0;

    await page.route(devices, async (route) => {
      const response = await route.fetch();
      const roster = await response.json();

      if (roster.household === true) {
        verifications++;

        await route.fulfill({ response, json: {} });
      } else {
        await route.fulfill({ response });
      }
    });

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    await page.reload();

    await expect(page.getByRole('status').filter({ hasText: /couldn’t open your vault/i })).toBeVisible();

    await expect(ledger(page)).toHaveCount(0);

    await expect(button(page, 'Unlock')).toBeEnabled();

    expect(verifications).toBe(1);

    await page.unroute(devices);

    await button(page, 'Unlock').click();

    await expectHousehold(page);
  },
);

test.describe('combined sign-up', () => {
  test.beforeEach(() => {
    test.skip(mode === 'off', 'Requires SINGLE_PASSKEY_SIGNUP=preview or on');
  });

  const followUpRequests = {
    return: [],
    reload: [[personalPrf], [householdPrf]],
    'one output': [[householdPrf]],
    'creation without PRF': [],
  };

  for (const [scenario, followUp] of Object.entries(followUpRequests)) {
    test(`opens Household with the combined passkey on ${scenario}`, tags, async ({ page }) => {
      const { cdp, credentialIds } = await virtualPasskey(page);
      const requests = await observePrfRequests(page, scenario === 'one output' ? 'household' : undefined);
      const asserted: string[] = [];

      cdp.on('WebAuthn.credentialAsserted', ({ credential }) => asserted.push(credential.credentialId));

      await signup(page, address(), scenario === 'creation without PRF' ? 'assertion-only' : 'normal');

      const registered = await credentialIds();

      expect(registered).toHaveLength(1);

      await createPasskeyHousehold(page);

      requests.length = 0;
      asserted.length = 0;

      await returnToPersonal(page, scenario === 'reload');

      await householdHome(page);

      await expectHousehold(page);

      const remaining = await credentialIds();

      expect(remaining).toEqual(registered);

      const expectedRequests = [[personalPrf, householdPrf], ...followUp];

      expect(requests).toEqual(expectedRequests);
      expect(asserted).toEqual(expectedRequests.flatMap(() => registered));
    });
  }

  test('opens Household by URL when Personal has no usable PRF output', tags, async ({ page }) => {
    await virtualPasskey(page);

    const requests = await observePrfRequests(page, 'personal');

    await signup(page, address());

    await createPasskeyHousehold(page);

    requests.length = 0;

    await signOut(page);

    await signIn(page);

    await expectLockedHome(page);

    await expect(button(page, 'Unlock')).toBeEnabled(householdSync);

    expect(requests).toEqual([[personalPrf, householdPrf]]);

    await page.goto('/en/household');

    await expectHousehold(page);

    expect(requests).toEqual([[personalPrf, householdPrf], [householdPrf]]);
  });

  test('honors another tab’s lock before opening either vault', tags, async ({ page }) => {
    await virtualPasskey(page);

    const requests = await observePrfRequests(page, 'personal');

    await signup(page, address());

    await createPasskeyHousehold(page);

    await signOut(page);

    requests.length = 0;

    await signIn(page);

    await expectLockedHome(page);

    await expect(button(page, 'Unlock')).toBeEnabled(householdSync);

    expect(requests).toEqual([[personalPrf, householdPrf]]);

    const lockChannelName = await page.evaluate(async () => {
      const session = await fetch('/api/auth/session');
      const body = await session.json();
      const { user } = body as { user: { id: string } };
      const name = `visomi-vault-lock:${user.id}`;
      const channel = new BroadcastChannel(name);
      const received = new Promise<void>((resolve) => {
        channel.addEventListener(
          'message',
          () => {
            channel.close();
            resolve();
          },
          { once: true },
        );
      });

      Object.defineProperty(window, 'syntheticLockReceived', { value: received });

      return name;
    });
    const other = await page.context().newPage();

    try {
      await other.goto(surfacePath('vault', '/en/home'));

      await other.evaluate((topic) => {
        const channel = new BroadcastChannel(topic);

        channel.postMessage('lock');
        channel.close();
      }, lockChannelName);

      await page.evaluate(
        () => (window as unknown as Window & { syntheticLockReceived: Promise<void> }).syntheticLockReceived,
      );

      await navigateWithinVault(page, '/en/household');

      await expectHousehold(page);

      expect(requests).toEqual([[personalPrf, householdPrf], [householdPrf]]);
    } finally {
      await other.close();
    }
  });

  for (const kind of [null, 'personal'] as const) {
    test(
      `adds the sign-in passkey to a PIN-first Household with ${kind ? 'the wrong' : 'no'} route kind`,
      tags,
      async ({ page }) => {
        const { credentialIds } = await virtualPasskey(page);
        const requests = await observePrfRequests(page);

        await signup(page, address());

        const original = await credentialIds();

        expect(original).toHaveLength(1);

        await householdHome(page);

        await createHousehold(page);

        await page.context().setExtraHTTPHeaders(authClientHeaders());

        await householdSettings(page, 'Household backup');

        await page.getByRole('link', { name: 'Manage your devices' }).click();

        await expect(page.getByText('Household vault', { exact: true })).toBeVisible();

        await openPairingWithKind(page, kind);

        const methods = page.getByRole('region', { name: 'Ways to unlock your vault', exact: true });

        await expect(methods.getByText('PIN (primary)', { exact: true })).toBeVisible();

        requests.length = 0;

        await methods.getByRole('button', { name: 'Add a passkey', exact: true }).click();

        await expect(methods.getByRole('status')).toHaveText(
          'You can now open your vault with this method in this browser.',
          householdSync,
        );

        const afterEnrollment = await credentialIds();

        expect(afterEnrollment).toEqual(original);
        expect(requests).toEqual([[householdPrf]]);

        await returnToPersonal(page);

        await householdHome(page);

        await expectHousehold(page);

        const afterReturn = await credentialIds();

        expect(afterReturn).toEqual(original);
      },
    );
  }

  test('opens an owned and an invited Household after returning', tags, async ({ page: owner, browser, baseURL }) => {
    test.setTimeout(180_000);

    await virtualPasskey(owner);

    await signup(owner, address());

    await householdHome(owner);

    await createHousehold(owner);

    const context = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      const member = await context.newPage();
      const { cdp, credentialIds } = await virtualPasskey(member);
      const requests = await observePrfRequests(member, 'household');
      const assertions: string[] = [];

      cdp.on('WebAuthn.credentialAsserted', ({ credential }) => assertions.push(credential.credentialId));
      const email = address();
      const name = 'Synthetic invited member';

      await signup(member, email);

      await createPasskeyHousehold(member, 'Synthetic member home');

      const registered = await credentialIds();

      expect(registered).toHaveLength(1);

      await householdSettings(owner, 'Invitations');

      await waitForRequestWindow(25);

      await owner.getByLabel('Invitee email address').fill(email);

      await owner.getByLabel('Invitee display name').fill(name);

      await button(owner, 'Create invitation').click();

      const url = await owner.getByLabel('Invitation link').inputValue();

      await button(owner, 'Close invitation link').click();

      await member.goto(url);

      await button(member, 'Accept invitation').click();

      requests.length = 0;

      await button(member, 'Use fingerprint or face').click();

      const code = member.getByTestId('household-pairing-code');

      await continueIfPrompted(member, code);

      await expect(code).toHaveText(/^\d{4} \d{4}$/, householdSync);

      await button(owner, 'Refresh members and invitations').click();

      await owner
        .getByRole('listitem')
        .filter({ hasText: name })
        .getByRole('button', { name: 'Review enrollment' })
        .click();

      const pairingCode = await code.innerText();

      await owner.getByLabel('Pairing code').fill(pairingCode);

      await owner
        .getByRole('region', { name: `Approve ${name}’s device` })
        .getByLabel('Household PIN')
        .fill(householdPin);

      await button(owner, 'Approve device').click();

      await expect(
        owner.getByText('You approved the device. Ask the invitee to finish linking it.', { exact: true }),
      ).toBeVisible(householdSync);

      await button(member, 'Finish joining').click();

      await continueIfPrompted(member, ledger(member));

      await expectHousehold(member);

      const invitedHousehold = new URL(member.url());

      expect(invitedHousehold.searchParams.has('scopeId')).toBe(true);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests).toEqual(requests.map(() => [householdPrf]));

      await expect
        .poll(() => storedHouseholdUses(member, invitedHousehold.searchParams.get('scopeId')!))
        .toEqual({
          resource: 'household',
          custody: 'household',
        });

      await waitForRequestWindow();

      await signOut(member);

      assertions.length = 0;
      requests.length = 0;

      const returnTo = invitedHousehold.pathname.replace(/^\/en/, '') + invitedHousehold.search;

      await signIn(member, returnTo);

      await expectHousehold(member);

      await expect(member).toHaveURL(invitedHousehold.href);

      expect(requests).toEqual([[personalPrf, householdPrf], [householdPrf]]);
      expect(assertions).toEqual([...registered, ...registered]);

      await waitForRequestWindow();

      await member.goto('/en/household');

      await expectHousehold(member);

      await expect(member).toHaveURL('/en/household');

      expect(requests).toEqual([[personalPrf, householdPrf], [householdPrf], [householdPrf]]);
      expect(assertions).toEqual([...registered, ...registered, ...registered]);

      const remaining = await credentialIds();

      expect(remaining).toEqual(registered);
    } finally {
      await context.close();
    }
  });

  test('uses the sign-in passkey and a Household PIN without PRF', tags, async ({ page }) => {
    const { credentialIds } = await virtualPasskey(page, false);

    await signup(page, address(), 'none');

    const registered = await credentialIds();

    expect(registered).toHaveLength(1);

    await householdHome(page);

    await createHousehold(page);

    await signOut(page);

    await signIn(page);

    await expect(page).toHaveURL('/en/home');

    await pin(page).fill(householdPin);

    await expect(button(page, 'Add expense')).toBeVisible(householdSync);

    await householdHome(page);

    await openHousehold(page, householdPin);

    const remaining = await credentialIds();

    expect(remaining).toEqual(registered);
  });
});
