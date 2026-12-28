import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';
import { generate } from 'otplib';

import { button } from './combined-passkey';
import { expect, surfacePath } from './fixtures';

export function confirmationCopy(locale: string) {
  return locale === 'es'
    ? {
        heading: 'Confirma que eres tú',
        passkey: 'Confirmar con llave de acceso',
        code: 'Código de verificación',
        confirm: 'Confirmar cambio',
        approve: 'Aprobar solicitud',
        cancel: 'Cancelar',
        back: 'Volver',
        another: 'Usar otro método',
        send: 'Enviar código a mi correo actual',
      }
    : {
        heading: 'Confirm it’s you',
        passkey: 'Confirm with a passkey',
        code: 'Verification code',
        confirm: 'Confirm change',
        approve: 'Approve request',
        cancel: 'Cancel',
        back: 'Go back',
        another: 'Use another method',
        send: 'Send a code to my current email',
      };
}

export async function openPasskeyConfirmation(page: Page, locale = 'en'): Promise<void> {
  const passkey = button(page, confirmationCopy(locale).passkey);

  await expect(passkey).toBeEnabled();

  await passkey.click();

  await expect(page).toHaveURL(surfacePath('vault', `/${locale}/vault/change-proof`));
}

export async function confirmChange(
  page: Page,
  source: { email: string } | { passkey: true; vault?: boolean } | { secret: string },
  locale = 'en',
): Promise<void> {
  const copy = confirmationCopy(locale);

  if ('passkey' in source) {
    const assertion = page.waitForResponse('**/change-proof/vault/verify');

    await button(page, copy.passkey).click();

    const result = await assertion;

    expect(result.ok()).toBe(true);

    return;
  }

  const field = page.getByLabel(copy.code, { exact: true });

  if ('email' in source) {
    const passkey = button(page, copy.passkey);

    await expect(field.or(passkey)).toBeVisible();

    const choosing = await passkey.isVisible();

    if (choosing) {
      await button(page, copy.another).click();

      await button(page, copy.send).click();
    }
  }

  await expect(field).toBeEditable();

  const getCode = 'email' in source ? () => readMailCode(source.email) : () => generate({ secret: source.secret });
  const code = await getCode();

  await field.fill(code);

  await button(page, copy.confirm).click();
}

export async function beginApproval(
  page: Page,
  source: { email: string } | { passkey: true },
  locale = 'en',
): Promise<void> {
  await button(page, confirmationCopy(locale).approve).click();

  await confirmChange(page, source, locale);
}

function interceptVaultPrompt() {
  const credentials = navigator.credentials;

  if (!credentials) {
    return;
  }

  const get = credentials.get.bind(credentials);

  credentials.get = async (options) => {
    if (location.pathname.endsWith('/vault/change-proof')) {
      const reject = (window as Window & { rejectVaultPrompt?: () => Promise<boolean> }).rejectVaultPrompt;
      const refused = await reject?.();

      if (refused) {
        throw new DOMException('Synthetic refusal', 'NotAllowedError');
      }
    }

    return get(options);
  };
}

export async function rejectVaultPrompts(page: Page, count: number) {
  let attempts = 0;

  await page.exposeFunction('rejectVaultPrompt', () => ++attempts <= count);

  await page.addInitScript(interceptVaultPrompt);

  await page.evaluate(interceptVaultPrompt);

  return () => attempts;
}
