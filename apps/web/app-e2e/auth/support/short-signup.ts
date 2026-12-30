import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { address, completeAuthRequest, expect, password, surfacePath, virtualPasskey } from './fixtures';
import { button, heading, pin } from './welcome';
import { enterEmail, enterSignup, verifyEmail } from './combined-passkey';

const labels = {
  en: {
    email: 'Email address',
    password: 'Use a password',
    create: 'Create an account',
    verification: 'Check your email',
    code: 'Verification code',
    plan: 'Your plan',
    submitPlan: 'See my plan',
    manual: 'Continue by hand',
    assistant: 'With my AI assistant',
    statement: 'Upload my bank statement',
    pin: 'Your PIN',
    repeatPin: 'Repeat your PIN',
    submitPin: 'Create PIN',
    submitExistingPin: 'Confirm PIN',
    home: 'Home',
    unavailable: 'We couldn’t load your data.',
    add: 'Add expense',
    amount: 'Amount',
    save: 'Save expense',
    words: 'Save your 12 words',
    savedWords: 'I saved all 12 words',
    confirmBackup: 'Confirm vault backup',
    viewWords: 'View my words',
    confirmPin: 'Your PIN',
    saved: 'Expense saved.',
    blocked: 'Save your 12 words before making another change.',
    cancel: 'Cancel',
  },
  es: {
    email: 'Correo electrónico',
    password: 'Usar contraseña',
    create: 'Crear una cuenta',
    verification: 'Revisa tu correo',
    code: 'Código de verificación',
    plan: 'Tu plan',
    submitPlan: 'Ver mi plan',
    manual: 'Seguir a mano',
    assistant: 'Con mi asistente de IA',
    statement: 'Subir mi estado de cuenta',
    pin: 'Tu PIN',
    repeatPin: 'Repite tu PIN',
    submitPin: 'Crear PIN',
    submitExistingPin: 'Confirmar PIN',
    home: 'Inicio',
    unavailable: 'No pudimos cargar tus datos.',
    add: 'Agregar gasto',
    amount: 'Monto',
    save: 'Guardar gasto',
    words: 'Guarda tus 12 palabras',
    savedWords: 'Ya guardé las 12 palabras',
    confirmBackup: 'Confirma el respaldo',
    viewWords: 'Ver mis palabras',
    confirmPin: 'Tu PIN',
    saved: 'Gasto guardado.',
    blocked: 'Guarda tus 12 palabras antes de hacer otro cambio.',
    cancel: 'Cancelar',
  },
} as const;

async function takeVerificationEmail(page: Page, output: string, email: string, locale: keyof typeof labels) {
  const contents = await readFile(join(process.env['E2E_TELEMETRY_DIR']!, 'mailbox.jsonl'), 'utf8');
  const messages = contents
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line) as { to: string; raw: string });
  const raw = messages.filter(({ to }) => to === email).at(-1)?.raw ?? '';
  const part = /Content-Type: text\/html[^\r\n]*[\s\S]*?\r?\n\r?\n([\s\S]*?)(?=\r?\n--)/i.exec(raw);

  if (!part) {
    throw new Error('Synthetic verification email has no HTML part');
  }

  const body = part[1]
    .replaceAll(/=\r?\n/g, '')
    .replaceAll(/=([A-F0-9]{2})/gi, (_, byte: string) => String.fromCharCode(Number.parseInt(byte, 16)));
  const folder = join(output, 'email', locale);
  const mail = await page.context().newPage();

  try {
    await mail.setViewportSize({ width: 390, height: 844 });

    await mail.setContent(Buffer.from(body, 'latin1').toString('utf8'));

    await mkdir(folder, { recursive: true });

    for (const colorScheme of ['light', 'dark'] as const) {
      await mail.emulateMedia({ colorScheme, reducedMotion: 'reduce' });

      await mail.screenshot({ path: join(folder, `${colorScheme}.png`), animations: 'disabled' });
    }
  } finally {
    await mail.close();
  }
}

export async function shortSignup(
  page: Page,
  method: 'pin' | 'passkey',
  locale: keyof typeof labels,
  capture = true,
  setupPin = completeShortPin,
) {
  const email = address();
  const copy = labels[locale];
  const dir =
    capture && page.context().browser()?.browserType().name() === 'chromium'
      ? process.env['VIS331_SCREENSHOTS_DIR']
      : undefined;
  const take = async (step: string) => {
    if (!dir) {
      return;
    }

    await page.mouse.move(0, 0);

    for (const colorScheme of ['light', 'dark'] as const) {
      const folder = join(dir, method, locale, colorScheme);

      await mkdir(folder, { recursive: true });

      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });

      await page.evaluate(() => document.fonts.ready);

      await page.screenshot({
        path: join(folder, `${step}.png`),
        animations: 'disabled',
        mask: [page.locator('[data-vault-recovery-words]')],
        maskColor: colorScheme === 'light' ? '#dce6e1' : '#24302b',
      });
    }
  };

  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ reducedMotion: 'reduce' });

  const keys = await (method === 'passkey' ? virtualPasskey(page) : undefined);

  if (method === 'pin') {
    await page.route(
      surfacePath('vault', '/api/auth/providers'),
      (route) => route.fulfill({ json: { passkey: true, password: true, totp: true, google: { enabled: false } } }),
      { times: 1 },
    );
  }

  if (dir) {
    await page.goto(surfacePath('site', `/${locale}/`));

    const start = page
      .getByRole('link', { name: locale === 'es' ? 'Hacer mi plan gratis' : 'Start my free plan', exact: true })
      .first();

    await expect(start).toBeVisible();

    await take('00-site');

    await start.click();

    await expect(page).toHaveURL(surfacePath('vault', `/${locale}/passkey/sign-up`));
  } else {
    await enterSignup(page, locale);
  }

  await expect(page.getByLabel(copy.email, { exact: true })).toBeEnabled({ timeout: 15_000 });

  await expect(heading(page, locale === 'es' ? 'Crea tu cuenta' : 'Create your account')).toBeVisible();

  await take('01-account');

  if (keys) {
    await enterEmail(page, email, locale);

    await expect(page.getByLabel(copy.code, { exact: true })).toBeVisible();

    await take('03-verify');

    if (dir) {
      await takeVerificationEmail(page, dir, email, locale);
    }

    await verifyEmail(page, email, locale);

    const fallback = button(page, locale === 'es' ? 'Usar la misma llave de acceso' : 'Use the same passkey');
    const welcome = page.waitForURL(`**/${locale}/welcome`);

    await Promise.race([welcome, fallback.waitFor()]);

    const needsFallback = await fallback.isVisible();

    if (needsFallback) {
      await fallback.click();
    }

    await welcome;
  } else {
    await page.getByRole('link', { name: copy.password, exact: true }).click();

    await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

    await page.locator('app-password-credentials:not([ngh])').waitFor();

    await take('02-password');

    await page.getByLabel(copy.email, { exact: true }).fill(email);

    await page.locator('#account-password').fill(password);

    await completeAuthRequest(page, 'password/sign-up', () => button(page, copy.create).press('Enter'));

    await expect(heading(page, copy.verification)).toBeVisible();

    await take('03-verify');

    const code = await readMailCode(email);

    await completeAuthRequest(page, 'email/verify', () => page.getByLabel(copy.code, { exact: true }).fill(code));

    await expect(page).toHaveURL(surfacePath('vault', `/${locale}/welcome`));

    await expect(page.getByLabel(copy.pin, { exact: true })).toBeVisible();

    await take('04-pin');

    await setupPin(page, locale, take);
  }

  await expect(heading(page, copy.plan)).toBeFocused();

  await expect(page.getByRole('button', { name: new RegExp(copy.assistant) })).toBeVisible();

  await expect(page.getByRole('button', { name: new RegExp(copy.statement) })).toBeVisible();

  await take('05-plan');

  return { copy, email, keys, take, locale, capturing: Boolean(dir) };
}

export const bootstrapPath = '**/devices/bootstrap';

export async function useDeferredRecoveryFixture(page: Page, deferred = true) {
  // Model an existing account by committing only the primary membership.
  await page.route(
    bootstrapPath,
    async (route) => {
      const { primary } = route.request().postDataJSON();
      const url = route.request().url();
      const response = await route.fetch({
        url: deferred ? url.replace('/devices/bootstrap', '/recovery-deferral') : url,
        postData: { primary },
      });

      // The legacy request never staged the recovery approval that this fixture discards.
      const scopePath = new URL(url).pathname.slice('/api/vault'.length, -'/devices/bootstrap'.length);

      await page.evaluate((path) => {
        for (const key of Object.keys(sessionStorage)) {
          if (key.startsWith('nive:g1:vault-recovery-enrollment:') && key.endsWith(path)) {
            sessionStorage.removeItem(key);
          }
        }
      }, scopePath);

      await route.fulfill({ response });
    },
    { times: 1 },
  );
}

export async function confirmShortBackup(
  page: Page,
  locale: keyof typeof labels,
  take?: (step: string) => Promise<void>,
) {
  const copy = labels[locale];
  const words = page.locator('[data-vault-recovery-words]');

  await expect(page.getByRole('heading', { name: copy.words, level: 1 })).toBeFocused({ timeout: 20_000 });

  await expect(words.locator('li')).toHaveCount(12);

  await expect(words).toHaveAttribute('translate', 'no');

  await expect(page.getByRole('navigation')).toHaveCount(0);

  await expect(page.getByLabel(copy.pin, { exact: true })).toHaveCount(0);

  const confirm = button(page, copy.confirmBackup);

  await expect(confirm).toBeDisabled();

  await take?.('vault-words');

  await page.getByRole('checkbox', { name: copy.savedWords, exact: true }).check();

  await confirm.click();
}

export async function enterShortPin(page: Page, locale: keyof typeof labels) {
  const copy = labels[locale];

  await page.getByLabel(copy.pin, { exact: true }).fill(pin);

  const repeat = page.getByLabel(copy.repeatPin, { exact: true });
  const needsConfirmation = await repeat.isVisible();

  if (needsConfirmation) {
    await repeat.fill(pin);
  }

  await button(page, needsConfirmation ? copy.submitPin : copy.submitExistingPin).click();
}

export async function completeShortPin(
  page: Page,
  locale: keyof typeof labels,
  take?: (step: string) => Promise<void>,
) {
  await enterShortPin(page, locale);

  await confirmShortBackup(page, locale, take);

  await expect(heading(page, labels[locale].plan)).toBeFocused();
}

export async function saveShortPlan(page: Page, journey: Awaited<ReturnType<typeof shortSignup>>) {
  const { copy, keys, take, locale } = journey;

  await button(page, copy.submitPlan).click();

  if (keys) {
    await confirmShortBackup(page, locale, take);

    const credentials = await keys.credentialIds();

    expect(credentials).toHaveLength(1);
  }

  await expect(heading(page, copy.home)).toBeVisible();

  await expect(page.locator('[data-vault-recovery-words]')).toHaveCount(0);

  await expect(button(page, copy.add)).toBeVisible();

  await expect(page.getByRole('status').filter({ hasText: copy.unavailable })).toHaveCount(0);

  await take('07-home');
}

export async function saveShortExpense(page: Page, journey: Awaited<ReturnType<typeof shortSignup>>) {
  const { copy, take, locale, capturing } = journey;

  await button(page, copy.add).click();

  await expect(heading(page, copy.add)).toBeVisible();

  await expect(page.getByLabel(copy.amount, { exact: true })).toBeFocused();

  await take('08-expense');

  await page.getByLabel(copy.amount, { exact: true }).fill('85');

  await page.locator('#quick-note').fill('Demo');

  await button(page, copy.save).click();

  await expect(page.getByRole('status').filter({ hasText: copy.saved })).toBeAttached();

  await expect(button(page, copy.add)).toBeFocused();

  await expect(page.getByText(/5,915(?![.\d])/)).toBeVisible();

  await expect(button(page, copy.viewWords)).toHaveCount(0);

  await take('09-expense-saved');

  if (!capturing) {
    return;
  }

  const navigation = page.getByRole('navigation');
  const household = locale === 'es' ? 'Hogar' : 'Household';

  await navigation.getByRole('link', { name: household, exact: true }).click();

  await expect(button(page, locale === 'es' ? 'Crear el Hogar' : 'Create Household')).toBeVisible();

  await take('10-household');

  await navigation.getByRole('link', { name: 'Personal', exact: true }).click();

  await expect(heading(page, 'Personal')).toBeVisible();

  await expect(
    page
      .getByRole('region', { name: locale === 'es' ? 'Últimos movimientos' : 'Latest movements', exact: true })
      .getByRole('link', { name: locale === 'es' ? 'Ver todos' : 'View all', exact: true }),
  ).toBeVisible();

  await take('11-personal');

  await navigation.getByRole('link', { name: copy.home, exact: true }).click();
}
