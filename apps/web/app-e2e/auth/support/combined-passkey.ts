import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expect, surfacePath } from './fixtures';

export const mode = process.env['SINGLE_PASSKEY_SIGNUP'] ?? 'off';
export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
export const verifyRegistration = '**/auth/passkeys/combined/registration/verify';
export const verifyAssertion = '**/auth/passkeys/combined/authentication/verify';
export const combinedTags = ['@sign-in', '@sign-up', '@passkeys', '@vault-setup', '@vault-unlock', '@runtime'];

export const copy = {
  en: { create: 'Create my passkey', email: 'Email address', code: 'Verification code' },
  es: { create: 'Crear mi llave de acceso', email: 'Correo electrónico', code: 'Código de verificación' },
} as const;

export async function enterSignup(page: Page, locale: 'en' | 'es' = 'en') {
  await page.goto(surfacePath('auth', `/${locale}/auth/sign-up`));

  if (mode === 'preview') {
    await expect(page.getByLabel(copy[locale].email, { exact: true })).toBeVisible();

    await page.goto(surfacePath('vault', `/${locale}/passkey/sign-up?preview=1`));
  } else {
    await link(page, copy[locale].create).click();
  }

  await expect(page).toHaveURL(/vault\.nive\.localhost:\d+\/(?:en|es)\/passkey\/sign-up/);

  await expect(button(page, copy[locale].create)).toBeVisible();
}

export async function enterEmail(page: Page, email: string, locale: 'en' | 'es' = 'en') {
  await page.getByLabel(copy[locale].email, { exact: true }).fill(email);

  await button(page, copy[locale].create).click();
}

export async function verifyEmail(page: Page, email: string, locale: 'en' | 'es' = 'en') {
  const code = page.getByLabel(copy[locale].code, { exact: true });

  await expect(code).toBeVisible();

  const value = await readMailCode(email);

  await code.fill(value);
}

export async function sessionHeaders(page: Page, origin: string) {
  const response = await page.request.get(`${origin}/api/auth/session`);
  const { csrfToken } = await response.json();

  return { origin, 'x-csrf-token': csrfToken };
}

export async function finishPrfSignup(page: Page): Promise<void> {
  // CDP exposes PRF during get(). Its create() behavior depends on the bundled Chromium.
  const welcome = page.waitForURL('**/en/welcome');
  const fallback = button(page, 'Use the same passkey');

  await Promise.race([welcome, fallback.waitFor()]);

  const needsFallback = await fallback.isVisible();

  if (needsFallback) {
    await fallback.click();
  }

  await welcome;
}

export async function signIn(page: Page, path = '') {
  await page.goto(surfacePath('auth', `/en/auth/sign-in${path}`));

  await link(page, 'Use your sign-in and vault passkey').click();

  await expect(page).toHaveURL(/vault\.nive\.localhost:\d+\/en\/passkey\/sign-in/);

  await button(page, 'Sign in with a passkey').click();
}
