import { readMailCode } from '@visomi-stack/dev-testing';

import {
  expect,
  test,
  address,
  password,
  expireEmailVerification,
  continueAfterSignup,
  passkeyEntry,
  signInDestination,
  surfacePath,
} from './support/fixtures';
import { openSignInMethods, pinSignInOnlyProviders } from './support/sign-in-providers';

const entryCopy = passkeyEntry
  ? { heading: 'Entra a Nive', primary: 'Entrar', alternate: 'Google o contraseña', englishPrimary: 'Sign in' }
  : {
      heading: 'Opciones para entrar',
      primary: 'Entrar con llave de acceso',
      alternate: 'Entrar con contraseña',
      englishPrimary: 'Sign in with a passkey',
    };

test(
  'keeps the device review destination when changing the sign-in language',
  { tag: ['@sign-in', '@i18n'] },
  async ({ page }) => {
    const destination = '/security/devices/review?requestId=11111111-1111-4111-8111-111111111111';

    await page.goto(`/en${destination}`);

    await page.getByRole('link', { name: 'Español', exact: true }).click();

    await expect(page).toHaveURL(signInDestination('es', destination));

    await expect(page.getByRole('link', { name: entryCopy.alternate, exact: true })).toBeVisible();
  },
);

test(
  'presents direct actions in both languages, mobile and dark mode',
  { tag: ['@sign-in', '@sign-up', '@i18n'] },
  async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });

    await pinSignInOnlyProviders(page);

    await page.goto(surfacePath('auth', '/es/auth/sign-in'));

    await expect(page.getByRole('heading', { name: entryCopy.heading, exact: true })).toBeVisible();

    await expect(page.getByRole('button', { name: entryCopy.primary, exact: true })).toBeVisible();

    await expect(page.getByRole('link', { name: entryCopy.alternate, exact: true })).toBeVisible();

    const switcher = page.getByRole('button', { name: 'Tema oscuro', exact: true });

    await expect(switcher).toBeEnabled();

    await switcher.focus();

    await page.keyboard.press('Space');

    await expect(switcher).toHaveAttribute('aria-pressed', 'true');

    await expect(page.locator('app-root')).toHaveClass(/dark/);

    const result2 = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

    expect(result2).toBe(true);

    await page.evaluate(() => document.fonts.ready);

    await page.screenshot({ path: info.outputPath('sign-in-es-mobile-dark.png'), animations: 'disabled' });

    await openSignInMethods(page, 'es');

    await page.getByRole('link', { name: 'Entrar con contraseña', exact: true }).click();

    await expect(page.getByRole('link', { name: 'English', exact: true })).toHaveAttribute(
      'href',
      '/en/auth/sign-in/password',
    );

    await page.getByRole('link', { name: 'English', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Sign in with a password', exact: true })).toBeVisible();

    await page.getByLabel('Email address', { exact: true }).fill('invalid-email');

    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    await expect(page.locator('#password-email')).toHaveAttribute('aria-invalid', 'true');

    await expect(page.locator('#password-email')).toBeFocused();

    await page.getByLabel('Email address', { exact: true }).fill(address());

    await page.getByLabel('Password', { exact: true }).fill('synthetic-incorrect-password');

    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    await expect(page.getByRole('alert')).toContainText('We couldn’t verify these details.');

    await expect(page.getByRole('alert')).toBeFocused();

    await expect(page.getByLabel('Password', { exact: true })).not.toHaveAttribute('aria-invalid', 'true');

    await expect(page.getByText('Complete this field.', { exact: true })).toBeHidden();

    await page.setViewportSize({ width: 1280, height: 900 });

    await page.goto(surfacePath('auth', '/en/auth/sign-in'));

    const lightSwitcher = page.getByRole('button', { name: 'Dark theme', exact: true });

    await expect(lightSwitcher).toBeEnabled();

    await expect(lightSwitcher).toHaveAttribute('aria-pressed', 'true');

    await lightSwitcher.focus();

    await page.keyboard.press('Enter');

    await expect(lightSwitcher).toHaveAttribute('aria-pressed', 'false');

    await expect(page.locator('app-root')).not.toHaveClass(/dark/);

    await page.screenshot({ path: info.outputPath('sign-in-en-desktop-light.png'), animations: 'disabled' });

    await page.emulateMedia({ reducedMotion: 'reduce' });

    await expect(lightSwitcher.locator('svg').first()).toHaveCSS('animation-name', 'none');

    await page.evaluate(() => {
      document.documentElement.style.zoom = '2';
    });

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

    expect(overflow).toBe(false);

    await expect(page.getByRole('button', { name: entryCopy.englishPrimary, exact: true })).toBeVisible();
  },
);

test(
  'requests and verifies a fresh email challenge after the displayed challenge expires',
  { tag: '@otp' },
  async ({ page }) => {
    const email = address();

    await page.clock.install();

    await page.goto(surfacePath('auth', '/en/auth/sign-up/password'));

    await page.getByLabel('Email address', { exact: true }).fill(email);

    await page.getByLabel('Password', { exact: true }).fill(password);

    await page.getByRole('button', { name: 'Create an account', exact: true }).click();

    await expect(page.getByLabel('Verification code', { exact: true })).toBeVisible();

    await expireEmailVerification(email);

    await page.clock.fastForward(11 * 60_000);

    await expect(page.getByLabel('Verification code', { exact: true })).toHaveCount(0);

    await page.route('**/auth/email/request', async (route) => {
      const response = await route.fetch();

      await page.clock.setSystemTime(Date.now());

      await route.fulfill({ response });
    });

    await page.getByRole('button', { name: 'Request a code', exact: true }).click();

    await expect(page.getByLabel('Verification code', { exact: true })).toBeEnabled();

    const code = await readMailCode(email);

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    await continueAfterSignup(page);

    await expect(page).toHaveURL('/en/welcome');
  },
);
