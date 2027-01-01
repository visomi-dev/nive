import { localCalendarDate } from '@nive/finance';
import type { Page } from '@playwright/test';

import { expectStackedActions } from './support/action-layout';
import { authClientHeaders, expect, register, test, waitForRequestWindow } from './support/fixtures';
import { createHousehold } from './support/household';
import { createLedgerAccount, seedLedgerMovement, setupPersonalVault, vaultSync } from './support/ledger';
import { shortSignup } from './support/short-signup';
import { button, heading, pin } from './support/welcome';

const resume = (page: Page) => page.getByRole('link', { name: 'Continue setup', exact: true });
const homeLink = (page: Page) => page.getByRole('navigation').getByRole('link', { name: 'Home', exact: true });

async function openEmptyPersonal(page: Page) {
  await page.context().addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await register(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);
}

async function checkpointKey(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch('/api/auth/session', { cache: 'no-store' });
    const body: unknown = await response.json();
    const { user } = body as { user: { id: string } };

    return `nive:g1:nive:welcome:${user.id}`;
  });
}

function storedCheckpoint(page: Page, key: string) {
  return page.evaluate((storageKey) => localStorage.getItem(storageKey), key);
}

async function storeCheckpoint(
  page: Page,
  key: string,
  step: 'goal' | 'import' | 'agent-plan' = 'import',
  short = false,
) {
  const methods = { goal: 'web', import: 'import', 'agent-plan': 'agent' };
  const value = JSON.stringify({
    version: 2,
    step,
    goal: 'spend',
    method: methods[step],
    period: step === 'agent-plan' ? 'biweekly' : 'monthly',
    limit: '12000',
    security: 'pin',
    vaultCreated: true,
    saveId: crypto.randomUUID(),
    importId: crypto.randomUUID(),
    ...(short && { short: true }),
  });

  const entry = { storageKey: key, draft: value };

  await page.evaluate(({ storageKey, draft }) => localStorage.setItem(storageKey, draft), entry);
}

async function addSyntheticExpense(page: Page) {
  await createLedgerAccount(page, 'Synthetic checking');

  await seedLedgerMovement(page, 'Synthetic checking', {
    kind: 'expense',
    date: localCalendarDate(new Date()),
    amountMinor: '28000',
    note: 'Synthetic groceries',
  });

  await expect(vaultSync(page)).toHaveText('Your data is synced');
}

async function unlockHome(page: Page) {
  await page.getByLabel('Your PIN', { exact: true }).fill(pin);

  await expect(heading(page, 'Home')).toBeVisible();
}

test(
  'clears a stale setup checkpoint after a Personal expense and keeps Home useful on reload',
  { tag: '@welcome' },
  async ({ page }) => {
    test.slow();

    await openEmptyPersonal(page);

    const key = await checkpointKey(page);

    await storeCheckpoint(page, key);

    await addSyntheticExpense(page);

    await expect.poll(() => storedCheckpoint(page, key)).not.toBeNull();

    await homeLink(page).click();

    const assertHome = async () => {
      await expect(page.getByRole('link', { name: 'Set your plan', exact: true })).toHaveAttribute(
        'href',
        '/app/en/personal/budget',
      );

      await expect(page.getByRole('link', { name: 'Add expense', exact: true })).toHaveAttribute(
        'href',
        '/app/en/personal/movements/add/expense',
      );

      await expect(page.getByRole('region', { name: 'Recent expenses' })).toContainText('Synthetic groceries');

      await expect(resume(page)).toHaveCount(0);

      await expect.poll(() => storedCheckpoint(page, key)).toBeNull();
    };

    await assertHome();

    await page.setExtraHTTPHeaders(authClientHeaders());

    await page.reload();

    await unlockHome(page);

    await assertHome();

    await page.getByRole('link', { name: 'Add expense', exact: true }).click();

    await expect(page.locator('app-movement-editor')).toBeVisible();
  },
);

async function openOldAssistantStep(page: Page, key: string, short: boolean) {
  await storeCheckpoint(page, key, 'agent-plan', short);

  const checkpoint = await storedCheckpoint(page, key);

  await page.setExtraHTTPHeaders(authClientHeaders());

  await page.goto('/app/en/welcome');

  await page.getByLabel('Your PIN', { exact: true }).fill(pin);

  await button(page, 'Unlock with PIN').click();

  return checkpoint;
}

async function openAssistantCheck(page: Page, key: string, short: boolean, title: string) {
  const checkpoint = await openOldAssistantStep(page, key, short);

  await expect(heading(page, title)).toBeVisible();

  await expect(page.getByText(/Checked at/)).toHaveCount(0);

  return checkpoint;
}

async function checkAssistantProgress(page: Page, message: string) {
  await Promise.all([page.waitForRequest('**/sync/pull'), button(page, 'Check progress').click()]);

  await expect(page.getByRole('status').filter({ hasText: message })).toContainText(/Checked at \d/);
}

test(
  'keeps the manual button in place while the assistant check finishes',
  { tag: '@onboarding-agent' },
  async ({ page }) => {
    const { copy } = await shortSignup(page, 'pin', 'es', false);
    const manual = button(page, copy.manual);
    let releaseStatus!: () => void;
    const statusHeld = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });

    await page.route(
      '**/api/vault/agent/status',
      async (route) => {
        const response = await route.fetch();

        await statusHeld;

        await route.fulfill({ response });
      },
      { times: 1 },
    );

    try {
      await page.getByRole('button', { name: copy.assistant }).click();

      await expect(heading(page, 'Conecta tu asistente de IA')).toBeFocused();

      await expect(manual).toBeInViewport({ ratio: 1 });

      const before = await manual.boundingBox();

      expect(before?.width).toBeGreaterThanOrEqual(44);
      expect(before?.height).toBeGreaterThanOrEqual(44);

      const { x, y, width, height } = before!;

      await page.mouse.move(x + width / 2, y + height / 2);

      await page.mouse.down();

      releaseStatus();

      await expect(heading(page, 'Conecta tu asistente')).toBeFocused();

      const after = await manual.boundingBox();

      await page.mouse.up();

      expect.soft(after, 'Manual button box after the status response').toEqual(before);

      await expect(heading(page, copy.plan)).toBeFocused();
    } finally {
      releaseStatus();
    }
  },
);

test('answers assistant checks and keeps empty setup resumable', { tag: '@onboarding-agent' }, async ({ page }) => {
  test.slow();

  await openEmptyPersonal(page);

  const key = await checkpointKey(page);
  const title = 'Your assistant is putting your plan together';
  const checkpoint = await openAssistantCheck(page, key, true, title);

  await checkAssistantProgress(page, 'Nothing has arrived from your assistant yet.');

  await expect(heading(page, title)).toBeVisible();

  await button(page, 'Go to Home').click();

  await expect(heading(page, 'Home')).toBeVisible();

  await expect(resume(page)).toBeVisible();

  await expect.poll(() => storedCheckpoint(page, key)).toBe(checkpoint);

  await resume(page).click();

  await expect(heading(page, title)).toBeVisible();
});

test(
  'answers assistant checks and finishes when data arrives during setup',
  { tag: '@onboarding-agent' },
  async ({ page }) => {
    test.slow();

    await openEmptyPersonal(page);

    const key = await checkpointKey(page);
    const title = 'Your movements are here';

    await openAssistantCheck(page, key, false, 'Your assistant is putting your plan together');

    const other = await page.context().newPage();

    await other.setExtraHTTPHeaders(authClientHeaders());

    await other.goto('/app/en/personal');

    await other.getByLabel('Your PIN', { exact: true }).fill(pin);

    await addSyntheticExpense(other);

    await checkAssistantProgress(page, 'One movement is here. You still need a budget.');

    await expect(heading(page, title)).toBeVisible();

    const planLink = page.getByRole('link', { name: 'Set your plan' });

    await expect(planLink).toHaveAttribute('href', '/app/en/personal/budget?schedule=biweekly');

    await expectStackedActions([planLink, button(page, 'Check progress')], {
      quiet: [button(page, 'Leave it for later')],
    });

    await button(page, 'Leave it for later').click();

    await expect(heading(page, 'Home')).toBeVisible();

    await expect.poll(() => storedCheckpoint(page, key)).toBeNull();

    await expect(resume(page)).toHaveCount(0);
  },
);

for (const short of [true, false]) {
  test(
    `opens Home from Welcome with data, no budget and an old assistant step (short: ${short})`,
    { tag: '@onboarding-agent' },
    async ({ page }) => {
      test.slow();

      await openEmptyPersonal(page);

      await addSyntheticExpense(page);

      const key = await checkpointKey(page);

      await openOldAssistantStep(page, key, short);

      await expect(heading(page, 'Home')).toBeVisible();

      await expect(page).toHaveURL('/app/en/home');

      await expect(page.getByRole('region', { name: 'Recent expenses' })).toContainText('Synthetic groceries');

      await expect.poll(() => storedCheckpoint(page, key)).toBeNull();

      await page.goto('/app/en/welcome');

      await page.getByLabel('Your PIN', { exact: true }).fill(pin);

      await button(page, 'Unlock with PIN').click();

      await expect(heading(page, 'Home')).toBeVisible();

      await expect(resume(page)).toHaveCount(0);
    },
  );
}

test(
  'keeps live unfinished setup with empty Personal when Home opens in another tab and reloads',
  { tag: '@welcome' },
  async ({ page }) => {
    test.slow();

    await openEmptyPersonal(page);

    const key = await checkpointKey(page);

    await storeCheckpoint(page, key, 'goal');

    await page.goto('/app/en/welcome');

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await button(page, 'Unlock with PIN').click();

    await button(page, 'Continue').click();

    const period = 'How often do you get paid?';

    await expect(heading(page, period)).toBeFocused();

    const checkpoint = await storedCheckpoint(page, key);

    expect(checkpoint).not.toBeNull();

    const home = await page.context().newPage();

    await home.setExtraHTTPHeaders(authClientHeaders());

    await home.goto('/app/en/home');

    await unlockHome(home);

    await expect(resume(home)).toBeVisible();

    await expect.poll(() => storedCheckpoint(home, key)).toBe(checkpoint);

    await home.reload();

    await unlockHome(home);

    await expect(resume(home)).toBeVisible();

    await expect.poll(() => storedCheckpoint(home, key)).toBe(checkpoint);

    await expect(heading(page, period)).toBeVisible();

    await resume(home).click();

    await expect(heading(home, period)).toBeVisible();
  },
);

test(
  'stays on Home with empty Personal and an existing Household',
  { tag: ['@welcome', '@household'] },
  async ({ page }) => {
    test.slow();

    await openEmptyPersonal(page);

    await page.getByRole('navigation').getByRole('link', { name: 'Household', exact: true }).click();

    await createHousehold(page);

    const key = await checkpointKey(page);

    await storeCheckpoint(page, key);

    await page.setExtraHTTPHeaders(authClientHeaders());

    await page.goto('/app/en/home');

    await unlockHome(page);

    const household = page.locator('app-home-spending').getByRole('link', { name: 'Household', exact: true });

    await expect(household).toHaveAttribute('href', '/app/en/household/expenses/charts', { timeout: 45_000 });

    await expect(resume(page)).toHaveCount(0);

    await expect.poll(() => storedCheckpoint(page, key)).toBeNull();

    await page.reload();

    await unlockHome(page);

    await expect(household).toBeVisible({ timeout: 45_000 });

    await expect(page).toHaveURL('/app/en/home');

    // The reload and both vault opens use the same account's request window.
    await waitForRequestWindow();

    await openOldAssistantStep(page, key, true);

    await expect(household).toBeVisible();

    await expect(page).toHaveURL('/app/en/home');
  },
);
