import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  createAccountPasskey,
  expect,
  password,
  signup,
  test,
  virtualPasskey,
  waitForRequestWindow,
} from './support/fixtures';
import {
  addExpense,
  createHousehold,
  householdHome,
  householdPin,
  householdSettings,
  householdSync,
} from './support/household';
import {
  createLedgerAccount,
  ledgerAccount,
  openPersonal,
  personalTopic,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';
import { capture, eraseSiteData, expectVaultCopyFits } from './support/site-data-eviction';
import { encryptedLedger } from './support/sync-retry';

const pin = '048261';
const newPin = '208146';
const household = 'Hogar de prueba';
const synced = 'Registro de prueba respaldado';
const unsent = 'Cambio de prueba sin enviar';
const spanishSynced = 'Tus datos están sincronizados';
const householdPending = 'A Household upload is waiting to sync.';
const captureEvidence = Boolean(process.env['SITE_DATA_EVICTION_CAPTURE_DIR']);
const missingBrowserData = 'Este navegador no tiene tus datos. Usa tus 12 palabras o vincula este dispositivo.';
const syncedRecovery = 'Ya puedes ver tus datos sincronizados. Es posible que falten cambios pendientes.';

test.use({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  reducedMotion: 'reduce',
  serviceWorkers: 'allow',
  actionTimeout: 15_000,
});

test.beforeEach(async ({ context }) => {
  await context.route('**://www.gonive.com/**', (route) => route.abort());
});

async function provisionPersonal(page: Page, method: 'pin' | 'passkey') {
  const email = await signup(page);

  if (method === 'passkey') {
    await createAccountPasskey(page, email);
  }

  await page.goto('/app/en/personal');

  const words = await setupPersonalVault(page, method, pin);

  return { email, words };
}

async function setupPersonal(page: Page, method: 'pin' | 'passkey' = 'pin') {
  const account = await provisionPersonal(page, method);

  await createLedgerAccount(page, synced);

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  return account;
}

async function leavePersonalEditUnsent(page: Page) {
  await page.context().setOffline(true);

  await expect(vaultSync(page)).toHaveText('Your data is offline');

  await createLedgerAccount(page, unsent);

  await expect(vaultSync(page)).toHaveText('Waiting for backup');

  const ledger = await encryptedLedger(page);

  expect(ledger.filter(({ store, values }) => store === 'outbox' && values.length > 0)).toHaveLength(1);
}

async function leaveHouseholdEditUnsent(page: Page) {
  await page.getByRole('link', { name: 'Add expense', exact: true }).click();

  await page.getByLabel('Amount', { exact: true }).fill('12.50');

  await page.getByLabel('Description', { exact: true }).fill(unsent);

  await page.evaluate(() => {
    const send = window.fetch.bind(window);

    // Service workers participate in the erase, so fail this write before it reaches the worker.
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);

      return url.pathname.endsWith('/sync/push')
        ? Promise.reject(new TypeError('Synthetic Household sync interruption'))
        : send(input, init);
    };
  });

  await page.getByRole('button', { name: 'Save transaction', exact: true }).click();

  await expect(page.getByText(householdPending, { exact: true })).toBeVisible(householdSync);

  await expect(page.getByLabel('Description', { exact: true })).toHaveValue(unsent);

  const ledger = await encryptedLedger(page);

  expect(ledger.filter(({ store, values }) => store === 'outbox' && values.length > 0)).toHaveLength(1);
}

async function freshCode(email: string, previous: string) {
  await expect.poll(() => readMailCode(email)).not.toBe(previous);

  return readMailCode(email);
}

async function confirmIdentity(page: Page, email: string, locale: 'es' | 'en', passkey: boolean) {
  const spanish = locale === 'es';
  const title = spanish ? 'Confirma que eres tú' : 'Confirm it’s you';

  await page.getByRole('link', { name: title, exact: true }).click();

  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();

  if (passkey) {
    await page.getByRole('button', { name: /^(Confirma con tu llave de acceso|Confirm with your passkey)$/ }).click();

    return;
  }

  const previous = await readMailCode(email);

  await page.getByLabel(spanish ? 'Contraseña actual' : 'Current password', { exact: true }).fill(password);

  await page.getByRole('button', { name: spanish ? 'Continuar' : 'Continue', exact: true }).click();

  const code = await freshCode(email, previous);

  await page.getByLabel(spanish ? 'Código de verificación' : 'Verification code', { exact: true }).fill(code);

  await page.getByRole('button', { name: spanish ? 'Verificar' : 'Verify', exact: true }).click();
}

async function returnToVault(page: Page, path: string, name: string, email?: string, usePasskey = false) {
  if (captureEvidence && !email) {
    await page.goto(`/app/en/${path}`);

    await expectVaultCopyFits(
      page,
      page.getByText("This browser doesn't have your data. Use your 12 words or link this device.", { exact: true }),
    );

    await waitForRequestWindow(path === 'household' ? 39 : 35);
  }

  await page.goto(`/app/es/${path}`);

  if (email) {
    await expect(page.getByRole('heading', { name: 'Entra a Nive', exact: true })).toBeVisible();

    if (usePasskey) {
      await page.getByRole('button', { name: 'Entrar', exact: true }).click();
    } else {
      const previous = await readMailCode(email);

      await page.getByRole('link', { name: /^(Usar contraseña|Entrar con contraseña)$/ }).click();

      await page.getByLabel('Correo electrónico', { exact: true }).fill(email);

      await page.getByLabel('Contraseña', { exact: true }).fill(password);

      await page.getByRole('button', { name: 'Entrar', exact: true }).click();

      const code = await freshCode(email, previous);

      await page.getByLabel('Código de verificación', { exact: true }).fill(code);
    }
  }

  const locked = page.getByRole('region', { name: 'Hola de nuevo', exact: true });
  const copy = locked.getByText(missingBrowserData, { exact: true });

  await expect(locked).toBeVisible();

  await expect(copy).toBeVisible();

  await expect(locked.getByRole('link')).toHaveText(['Usa tus 12 palabras', 'Conectar con otro dispositivo']);

  await expect(locked.getByRole('button')).toHaveText(['Cerrar sesión']);

  await expect(locked.getByLabel('Tu PIN', { exact: true })).toHaveCount(0);

  await expect(locked.getByRole('status').filter({ hasText: /\S/ })).toHaveCount(0);

  await expect(page.getByText(synced, { exact: true })).toHaveCount(0);

  await expect(page.getByText(unsent, { exact: true })).toHaveCount(0);

  await expect(page.getByRole('alert')).toHaveCount(0);

  if (!captureEvidence) {
    return;
  }

  await expectVaultCopyFits(page, copy);

  await capture(page, `${name}-return`);
}

async function recoverWithWords(
  page: Page,
  email: string,
  words: string,
  name: string,
  method: 'pin' | 'passkey' = 'pin',
) {
  await page.getByRole('link', { name: 'Usa tus 12 palabras', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Recupera tu bóveda', exact: true })).toBeVisible();

  const input = page.getByLabel('Tus 12 palabras', { exact: true });
  const verify = page.getByRole('link', { name: 'Confirma que eres tú', exact: true });

  await expect(input.or(verify)).toBeVisible(householdSync);

  const needsVerification = await verify.isVisible();

  if (needsVerification) {
    await waitForRequestWindow(24);

    await confirmIdentity(page, email, 'es', method === 'passkey');
  }

  await expect(input).toBeVisible(householdSync);

  await input.fill(words);

  if (method === 'pin') {
    const usePin = page.getByRole('button', { name: 'Usar un PIN', exact: true });
    const field = page.getByLabel('Tu PIN', { exact: true });

    await expect(usePin.or(field)).toBeVisible();

    const canChoosePin = await usePin.isVisible();

    if (canChoosePin) {
      await usePin.click();
    }

    await field.fill(newPin);

    await page.getByLabel('Repite tu PIN', { exact: true }).fill(newPin);
  }

  await page
    .getByRole('button', {
      name: method === 'pin' ? 'Recuperar con un PIN' : 'Recuperar con huella o rostro',
      exact: true,
    })
    .click();

  const family = name.startsWith('household');
  const open = page
    .getByRole('listitem')
    .filter({ has: page.getByText(family ? 'Bóveda del hogar' : 'Bóveda personal', { exact: true }) })
    .getByRole('link', { name: /^(Desbloquea tu bóveda|Ver mi bóveda personal)$/ });

  await expect(open).toBeVisible(householdSync);

  await expect(page.getByText('Recuperada', { exact: true })).toHaveCount(family ? 2 : 1, householdSync);

  if (!family) {
    const path = await open.evaluate((link: HTMLAnchorElement) => link.pathname);

    await expect(open).toHaveText(path === '/app/es/vault' ? 'Ver mi bóveda personal' : 'Desbloquea tu bóveda');
  }

  const copy = page.getByText(syncedRecovery, { exact: true });

  await expect(copy).toBeVisible();

  if (captureEvidence) {
    await expectVaultCopyFits(page, copy);

    await capture(page, `${name}-recovered`);
  }

  await open.click();
}

async function openRecoveredPersonal(page: Page) {
  await expect(page).toHaveURL(/\/(personal|vault)(?:[?#]|$)/);

  if (!new URL(page.url()).pathname.endsWith('/vault')) {
    return;
  }

  await expect(openPersonal(page)).toBeVisible();

  await openPersonal(page).click();
}

async function expectRestoredPersonal(page: Page) {
  await openRecoveredPersonal(page);

  await personalTopic(page, 'accounts');

  await expect(ledgerAccount(page, synced)).toBeVisible();

  await expect(page.getByText(unsent, { exact: true })).toHaveCount(0);

  await expect(page.getByRole('alert')).toHaveCount(0);
}

async function backUpHousehold(page: Page, email: string, words: string) {
  await householdSettings(page, 'Household backup');

  const wordsInput = page.getByLabel('Your 12 words', { exact: true });
  const verify = page.getByRole('link', { name: 'Confirm it’s you', exact: true });
  const unlock = page.getByLabel('Your PIN', { exact: true });
  const ready = page.getByRole('button', { name: 'Replace this backup', exact: true });
  const save = async () => {
    await expect(wordsInput.or(unlock)).toBeVisible(householdSync);

    const needsUnlock = await unlock.isVisible();

    if (needsUnlock) {
      await unlock.fill(householdPin);
    }

    await wordsInput.fill(words);

    await page.getByLabel('Household PIN', { exact: true }).fill(householdPin);

    await page.getByRole('button', { name: 'Set up backup', exact: true }).click();
  };

  await page.getByRole('button', { name: 'Set up household backup', exact: true }).click();

  await expect(wordsInput.or(verify)).toBeVisible(householdSync);

  const verifyBeforeSave = await verify.isVisible();

  if (verifyBeforeSave) {
    await confirmIdentity(page, email, 'en', false);
  }

  await save();

  await expect(ready.or(verify)).toBeVisible(householdSync);

  const verifyAfterSave = await verify.isVisible();

  if (verifyAfterSave) {
    await confirmIdentity(page, email, 'en', false);

    await save();
  }

  await expect(ready).toBeVisible(householdSync);

  await householdHome(page);
}

async function setupHousehold(page: Page) {
  const { email, words } = await provisionPersonal(page, 'pin');

  await householdHome(page);

  await createHousehold(page, { name: household, owner: 'Persona de prueba' });

  await waitForRequestWindow(24);

  await backUpHousehold(page, email, words);

  await waitForRequestWindow(24);

  await addExpense(page, synced);

  return { email, words };
}

async function expectRestoredHousehold(page: Page) {
  await expect(page.getByRole('heading', { name: household, exact: true })).toBeVisible(householdSync);

  await expect(page.getByRole('link', { name: new RegExp(synced) })).toContainText('$8.50');

  await expect(page.getByText(unsent, { exact: true })).toHaveCount(0);

  await expect(page.getByText('Hay datos del Hogar pendientes de sincronizar.', { exact: true })).toHaveCount(0);

  await page.getByRole('link', { name: 'Ver todos', exact: true }).click();

  await expect(page.getByText(synced, { exact: true })).toBeVisible();

  await expect(page.getByText(unsent, { exact: true })).toHaveCount(0);
}

async function captureUsualPin(page: Page) {
  if (!captureEvidence) {
    return;
  }

  await waitForRequestWindow(20);

  await page.goto('/app/es/personal');

  await expect(page.getByLabel('Tu PIN', { exact: true })).toBeVisible();

  await expect(page.getByText(missingBrowserData, { exact: true })).toHaveCount(0);

  await expectVaultCopyFits(page, page.getByText('Tu PIN', { exact: true }));

  await capture(page, 'personal-usual-pin');
}

test(
  'Personal returns through the 12 words after site-data erase, cookies kept',
  { tag: ['@personal', '@recovery'] },
  async ({ page }) => {
    test.setTimeout(180_000);
    const name = 'personal-cookies-kept';
    const { email, words } = await setupPersonal(page);

    await leavePersonalEditUnsent(page);

    await eraseSiteData(page, true, true);

    await waitForRequestWindow(35);

    await returnToVault(page, 'personal', name);

    await recoverWithWords(page, email, words, name);

    await expectRestoredPersonal(page);

    await expect(vaultSync(page)).toHaveText(spanishSynced);

    await captureUsualPin(page);
  },
);

test(
  'Household restores its backed-up space after site-data erase, cookies kept',
  { tag: ['@household', '@recovery'] },
  async ({ page }) => {
    test.setTimeout(240_000);
    const name = 'household-cookies-kept';
    const { email, words } = await setupHousehold(page);

    await leaveHouseholdEditUnsent(page);

    await eraseSiteData(page, true);

    await waitForRequestWindow(39);

    await returnToVault(page, 'household', name);

    await recoverWithWords(page, email, words, name);

    await expectRestoredHousehold(page);

    await expect(vaultSync(page)).toHaveText(spanishSynced);
  },
);

test(
  'a surviving passkey signs in after site-data erase and sets up the recovered Personal vault',
  { tag: ['@personal', '@recovery'] },
  async ({ page, browserName }) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Only Chromium has the virtual PRF authenticator used here.
    test.skip(browserName !== 'chromium', 'Requires a Chromium WebAuthn PRF virtual authenticator');
    test.setTimeout(180_000);
    const name = 'personal-passkey';
    const { credentialIds } = await virtualPasskey(page);
    const { email, words } = await setupPersonal(page, 'passkey');
    const before = await credentialIds();

    expect(before).toHaveLength(1);

    await leavePersonalEditUnsent(page);

    await eraseSiteData(page, false, true);

    await waitForRequestWindow(38);

    const afterErase = await credentialIds();

    expect(afterErase).toEqual(before);

    await returnToVault(page, 'personal', name, email, true);

    await recoverWithWords(page, email, words, name, 'passkey');

    await expectRestoredPersonal(page);

    await expect(vaultSync(page)).toHaveText(spanishSynced);

    const afterRecovery = await credentialIds();

    expect(afterRecovery).toEqual(before);
  },
);
