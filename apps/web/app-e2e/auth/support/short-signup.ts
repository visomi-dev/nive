import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  address,
  completeAuthRequest,
  expect,
  password,
  saveRecoveryWords,
  surfacePath,
  virtualPasskey,
} from './fixtures';
import { button, heading, pin } from './welcome';

const labels = {
  en: {
    email: 'Email address',
    passkey: 'Create with fingerprint or face',
    password: 'Use a password',
    create: 'Create an account',
    verification: 'Check your email',
    code: 'Verification code',
    vaultPasskey: 'Create vault passkey',
    plan: 'Your plan',
    submitPlan: 'See my plan',
    manual: 'Continue by hand',
    assistant: 'With my AI assistant',
    statement: 'Upload my bank statement',
    vault: 'Create your vault',
    pin: 'Local unlock PIN',
    repeatPin: 'Confirm your new PIN',
    submitPin: 'Set up with PIN',
    home: 'Home',
    add: 'Add expense',
    amount: 'Amount',
    save: 'Save expense',
    viewWords: 'View my words',
    confirmPin: 'Confirm local PIN',
    saved: 'Expense saved.',
    blocked: 'Save your 12 words before making another change.',
    cancel: 'Back to Home',
  },
  es: {
    email: 'Correo electrónico',
    passkey: 'Crear con huella o rostro',
    password: 'Usar contraseña',
    create: 'Crear una cuenta',
    verification: 'Revisa tu correo',
    code: 'Código de verificación',
    vaultPasskey: 'Crear llave de acceso de la bóveda',
    plan: 'Tu plan',
    submitPlan: 'Ver mi plan',
    manual: 'Seguir a mano',
    assistant: 'Con mi asistente de IA',
    statement: 'Subir mi estado de cuenta',
    vault: 'Crea tu bóveda',
    pin: 'PIN de desbloqueo local',
    repeatPin: 'Confirma tu nuevo PIN',
    submitPin: 'Configurar con PIN',
    home: 'Inicio',
    add: 'Agregar gasto',
    amount: 'Monto',
    save: 'Guardar gasto',
    viewWords: 'Ver mis palabras',
    confirmPin: 'Confirma tu PIN local',
    saved: 'Gasto guardado.',
    blocked: 'Guarda tus 12 palabras antes de hacer otro cambio.',
    cancel: 'Volver a Inicio',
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

export async function shortSignup(page: Page, method: 'pin' | 'passkey', locale: keyof typeof labels, capture = true) {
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

    for (const colorScheme of ['light', 'dark'] as const) {
      const folder = join(dir, method, locale, colorScheme);

      await mkdir(folder, { recursive: true });

      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });

      await page.screenshot({ path: join(folder, `${step}.png`), animations: 'disabled' });
    }
  };

  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ reducedMotion: 'reduce' });

  const keys = await (method === 'passkey' ? virtualPasskey(page) : undefined);

  if (dir) {
    await page.goto(surfacePath('site', `/${locale}/`));

    const start = page
      .getByRole('link', { name: locale === 'es' ? 'Hacer mi plan gratis' : 'Start my free plan', exact: true })
      .first();

    await expect(start).toBeVisible();

    await take('00-site');

    await start.click();
  } else {
    await page.goto(surfacePath('auth', `/${locale}/auth/sign-up`));
  }

  await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

  await expect(page.getByRole('link', { name: copy.password, exact: true })).toBeVisible();

  await take('01-account');

  if (keys) {
    await page.getByLabel(copy.email, { exact: true }).fill(email);

    await button(page, copy.passkey).click();
  } else {
    await page.getByRole('link', { name: copy.password, exact: true }).click();

    await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

    await page.locator('app-password-credentials:not([ngh])').waitFor();

    await take('02-password');

    await page.getByLabel(copy.email, { exact: true }).fill(email);

    await page.locator('#account-password').fill(password);

    await completeAuthRequest(page, 'password/sign-up', () => button(page, copy.create).press('Enter'));
  }

  await expect(heading(page, copy.verification)).toBeVisible();

  await take('03-verify');

  const code = await readMailCode(email);

  if (dir && method === 'passkey') {
    await takeVerificationEmail(page, dir, email, locale);
  }

  await completeAuthRequest(page, 'email/verify', () => page.getByLabel(copy.code, { exact: true }).fill(code));

  if (keys) {
    await expect(page).toHaveURL(surfacePath('vault', `/${locale}/vault/onboarding`));

    await expect(button(page, copy.vaultPasskey)).toBeVisible();

    await take('04-vault-passkey');

    await button(page, copy.vaultPasskey).click();
  } else {
    await expect(page).toHaveURL(surfacePath('vault', `/${locale}/welcome`));

    await expect(page.getByLabel(copy.pin, { exact: true })).toBeVisible();

    await take('04-pin');

    await completeShortPin(page, locale);
  }

  await expect(heading(page, copy.plan)).toBeFocused();

  await expect(page.getByRole('button', { name: new RegExp(copy.assistant) })).toBeVisible();

  await expect(page.getByRole('button', { name: new RegExp(copy.statement) })).toBeVisible();

  await take('05-plan');

  return { copy, email, keys, take };
}

async function completeShortBootstrap(page: Page, activate: () => Promise<void>) {
  const [bootstrap] = await Promise.all([
    page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/recovery-deferral'),
    ),
    activate(),
  ]);

  expect(bootstrap.ok()).toBe(true);
}

export async function completeShortPin(page: Page, locale: keyof typeof labels) {
  const copy = labels[locale];

  await page.getByLabel(copy.pin, { exact: true }).fill(pin);

  await page.getByLabel(copy.repeatPin, { exact: true }).fill(pin);

  await completeShortBootstrap(page, () => button(page, copy.submitPin).click());
}

export async function saveShortPlan(page: Page, journey: Awaited<ReturnType<typeof shortSignup>>) {
  const { copy, keys, take } = journey;

  await button(page, copy.submitPlan).click();

  if (keys) {
    await expect(button(page, copy.vault)).toBeVisible();

    await take('06-vault-assertion');

    await completeShortBootstrap(page, () => button(page, copy.vault).click());

    const credentials = await keys.credentialIds('vault.nive.localhost');

    expect(credentials).toHaveLength(1);
  }

  await expect(heading(page, copy.home)).toBeVisible();

  await expect(page.locator('[data-vault-recovery-words]')).toHaveCount(0);

  await expect(button(page, copy.add)).toBeVisible();

  await expect(
    page.getByText(/Your data is unavailable right now|Tus datos no están disponibles en este momento/),
  ).toHaveCount(0);

  await take('07-home');
}

export async function saveShortExpense(page: Page, journey: Awaited<ReturnType<typeof shortSignup>>) {
  const { copy, take } = journey;

  await button(page, copy.add).click();

  await expect(heading(page, copy.add)).toBeFocused();

  await take('08-expense');

  await page.getByLabel(copy.amount, { exact: true }).fill('85');

  await page.locator('#quick-note').fill('Demo');

  await button(page, copy.save).click();

  await expect(page.getByRole('status').filter({ hasText: copy.saved })).toBeAttached();

  await expect(button(page, copy.add)).toBeFocused();

  await expect(page.getByRole('heading', { name: /5,915(?![.\d])/ })).toBeVisible();

  await expect(button(page, copy.viewWords)).toBeVisible();

  await take('09-expense-saved');

  await button(page, copy.viewWords).click();

  if (!journey.keys) {
    const recoveryPin = page.getByLabel(copy.confirmPin, { exact: true });

    await expect(recoveryPin).toBeFocused();

    await take('10-confirm-recovery-pin');

    await recoveryPin.fill(pin);

    await button(page, copy.viewWords).click();
  }

  const words = page.locator('[data-vault-recovery-words] li');

  await expect(words).toHaveCount(12, { timeout: 20_000 });

  await take('10-words');

  if (copy === labels.en) {
    await saveRecoveryWords(page);
  } else {
    await page.getByRole('checkbox', { name: 'Ya guardé las 12 palabras', exact: true }).check();

    await button(page, 'Confirma el respaldo').click();
  }

  const confirmed = copy === labels.en ? 'Your vault backup is ready to use.' : 'Tu respaldo está listo para usarse.';

  await expect(page.getByRole('status').filter({ hasText: confirmed })).toBeVisible();

  await expect(button(page, copy.viewWords)).toHaveCount(0);

  await expect(
    page.getByText(/Your data is unavailable right now|Tus datos no están disponibles en este momento/),
  ).toHaveCount(0);

  await take('11-words-saved');
}
