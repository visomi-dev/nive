import { readMailCode } from '@visomi-stack/dev-testing';
import type { Page } from '@playwright/test';

import { button, inspectCredential, link } from './support/combined-passkey';
import {
  authClientHeaders,
  createAccountPasskey,
  expect,
  saveRecoveryWords,
  signup,
  surfacePath,
  test,
  virtualPasskey,
} from './support/fixtures';
import { createHousehold, householdHome } from './support/household';

const directory = process.env['REPLACEMENT_SCREENSHOTS'];
const path = '/app/es/vault/passkeys';
const endpoint = '**/auth/passkeys/change/replace';
const pin = '048261';

test.use({ viewport: { width: 390, height: 844 }, colorScheme: 'light' });

async function shot(page: Page, name: string) {
  if (!directory) {
    return;
  }

  await page.evaluate(() => document.fonts.ready);

  await page.screenshot({ path: `${directory}/${name}.png`, animations: 'disabled' });
}

test(
  'replaces the old passkey after explicit proof and resumes the vaults after an incomplete rewrap',
  { tag: ['@passkeys', '@vault-unlock', '@household'] },
  async ({ page, browser, browserName, context }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Virtual WebAuthn requires Chromium CDP.
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');

    test.slow();
    const email = await signup(page);
    const { cdp, authenticatorId, credentialIds } = await virtualPasskey(page);

    await createAccountPasskey(page, email);

    await page.goto('/app/en/vault');

    await button(page, 'Set up my vault').click();

    await button(page, 'Use a PIN').click();

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await page.getByLabel('Repeat your PIN', { exact: true }).fill(pin);

    await button(page, 'Create PIN').click();

    await saveRecoveryWords(page);

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

    await householdHome(page);

    await expect(button(page, 'Create Household')).toBeEnabled();

    await createHousehold(page);

    await page.goto(path);

    await expect(button(page, 'Cambiar llave de acceso')).toBeEnabled();

    await shot(page, '01-passkeys');

    await button(page, 'Cambiar llave de acceso').click();

    await expect(button(page, 'Enviar un código por correo')).toBeVisible();

    await expect(button(page, 'Usar mi app de autenticación')).toHaveCount(0);

    await expect(button(page, 'Cambia el nombre')).toHaveCount(0);

    await expect(link(page, 'Administra tus llaves para iniciar sesión')).toHaveCount(0);

    await expect(link(page, 'Abre la configuración de tu bóveda')).toHaveCount(0);

    await shot(page, '02-proof-options');

    await button(page, 'Enviar un código por correo').click();

    const codeInput = page.getByLabel('Código de verificación', { exact: true });

    await expect(codeInput).toBeVisible();

    await shot(page, '03-email-code');

    const code = await readMailCode(email);

    await codeInput.fill(code === '000000' ? '111111' : '000000');

    await button(page, 'Verificar').click();

    await expect(page.getByText('No pudimos verificar los datos.', { exact: false })).toBeVisible();

    await expect(codeInput).toHaveValue('');

    await expect(codeInput).toBeEnabled();

    await codeInput.fill(code);

    await button(page, 'Verificar').click();

    await expect(page.getByRole('heading', { name: 'Bóveda personal', exact: true })).toBeVisible();

    await button(page, 'Cancelar').click();

    await button(page, 'Cambiar llave de acceso').click();

    await button(page, 'Usar mi llave de acceso actual').click();

    await expect(page.getByRole('heading', { name: 'Bóveda personal', exact: true })).toBeVisible();

    await shot(page, '04-check-vaults');

    const personal = page.getByRole('region', { name: 'Bóveda personal', exact: true });
    const household = page.getByRole('region', { name: 'Bóveda del hogar', exact: true });

    await personal.getByLabel('Tu PIN', { exact: true }).fill(pin);

    await expect(personal.getByText('Confirmaste tu PIN.', { exact: true })).toBeVisible();

    await button(page, 'Revisar mis bóvedas').click();

    await expect(
      page.getByText('Configura un PIN o tus 12 palabras en Bóveda del hogar.', { exact: true }),
    ).toBeVisible();

    await shot(page, '05-backup-required');

    await household.getByLabel('Tu PIN', { exact: true }).fill(pin);

    await expect(household.getByText('Confirmaste tu PIN.', { exact: true })).toBeVisible();

    await button(page, 'Revisar mis bóvedas').click();

    await expect(button(page, 'Crear mi nueva llave de acceso')).toBeVisible();

    await shot(page, '06-create-passkey');

    await page.evaluate(() => {
      const create = navigator.credentials.create;

      navigator.credentials.create = async () => {
        navigator.credentials.create = create;

        throw new DOMException('', 'InvalidStateError');
      };
    });

    await button(page, 'Crear mi nueva llave de acceso').click();

    await expect(page.getByText('Elige otro dispositivo u otro proveedor de llaves de acceso.')).toBeVisible();

    await expect(button(page, 'Crear mi nueva llave de acceso')).toBeEnabled();

    await shot(page, '11-choose-another-provider');

    const [oldId] = await credentialIds();

    // This switches the virtual provider after old-key proof. The server still holds the old key.
    await cdp.send('WebAuthn.removeCredential', { authenticatorId, credentialId: oldId });

    const oldSession = await page.request.get('/api/auth/session').then((result) => result.json());
    const cookies = await context.cookies(page.url());
    const previousCookie = cookies.find(({ name }) => name === 'visomi.sid');

    expect(previousCookie).toBeDefined();
    const staged = page.waitForResponse(`${endpoint}/registration/verify`);
    const committed = page.waitForResponse(`${endpoint}/commit`);

    await button(page, 'Crear mi nueva llave de acceso').click();

    const registration = await staged;

    await expect(button(page, 'Confirmar mi nueva llave de acceso')).toBeEnabled();

    await shot(page, '07-confirm-new-passkey');

    await page.evaluate(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      let dismissed = false;

      navigator.credentials.get = async (options) => {
        if (!dismissed) {
          dismissed = true;

          throw new DOMException('', 'NotAllowedError');
        }

        const credential = await get(options);

        if (credential instanceof PublicKeyCredential) {
          const extensions = credential.getClientExtensionResults();

          if (extensions.prf?.results?.second) {
            delete extensions.prf.results.second;
            Object.defineProperty(credential, 'getClientExtensionResults', { value: () => extensions });
          }
        }

        return credential;
      };
    });

    await button(page, 'Confirmar mi nueva llave de acceso').click();

    await expect(page.getByText('Se cerró la solicitud de llave de acceso. Inténtalo de nuevo.')).toBeVisible();

    await expect(button(page, 'Confirmar mi nueva llave de acceso')).toBeEnabled();

    await shot(page, '12-confirmation-dismissed');

    await button(page, 'Confirmar mi nueva llave de acceso').click();

    const swap = await committed;

    expect(registration.status()).toBe(200);
    expect(swap.status()).toBe(200);
    inspectCredential(registration.request(), true, true);
    inspectCredential(swap.request(), false, true);
    const next = await swap.json();

    expect(next.csrfToken).not.toBe(oldSession.csrfToken);
    const rotatedCookies = await context.cookies(page.url());
    const newCookie = rotatedCookies.find(({ name }) => name === 'visomi.sid');

    expect(newCookie?.value).not.toBe(previousCookie?.value);

    await expect(page.getByText('Cambiaste tu llave de acceso.', { exact: true })).toBeVisible();

    await expect(page.getByRole('heading', { name: 'Termina de actualizar este dispositivo' })).toBeVisible();

    await expect(personal).toHaveCount(0);

    await expect(household).toBeVisible();

    await expect(credentialIds()).resolves.toHaveLength(1);

    await shot(page, '08-replaced-household-pending');

    await page.reload();

    await expect(button(page, 'Cambiar llave de acceso')).toBeEnabled();

    await expect(page.getByRole('heading', { name: 'Termina de actualizar este dispositivo' })).toBeVisible();

    await shot(page, '09-resume-after-reload');

    await household.getByLabel('Tu PIN', { exact: true }).fill(pin);

    await expect(page.getByRole('heading', { name: 'Termina de actualizar este dispositivo' })).toHaveCount(0);

    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    const secondBrowser = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
      viewport: { width: 390, height: 844 },
      colorScheme: 'light',
    });

    try {
      const peer = await secondBrowser.newPage();
      const synced = await virtualPasskey(peer);

      await synced.cdp.send('WebAuthn.addCredential', {
        authenticatorId: synced.authenticatorId,
        credential: credentials[0],
      });

      await peer.goto(surfacePath('vault', '/app/es/passkey/sign-in?returnTo=%2Fvault'));

      await button(peer, 'Entrar').click();

      await expect(peer).toHaveURL('/app/es/vault?open=combined');

      await expect(link(peer, 'Vincular un dispositivo')).toBeVisible();

      await shot(peer, '10-new-browser');
    } finally {
      await secondBrowser.close();
    }
  },
);
