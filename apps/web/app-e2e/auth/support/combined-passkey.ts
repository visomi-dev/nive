import type { ConsoleMessage, Page, Request } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expect, signInDestination, surfacePath } from './fixtures';

export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
export const verifyRegistration = '**/auth/passkeys/combined/registration/verify';
export const verifyAssertion = '**/auth/passkeys/combined/authentication/verify';
export const combinedTags = ['@sign-in', '@sign-up', '@passkeys', '@vault-setup', '@vault-unlock', '@runtime'];

export const copy = {
  en: { create: 'Create my account', email: 'Email address', code: 'Verification code' },
  es: { create: 'Crear mi cuenta', email: 'Correo electrónico', code: 'Código de verificación' },
} as const;

export async function enterSignup(page: Page, locale: 'en' | 'es' = 'en') {
  const destination = surfacePath('vault', `/${locale}/passkey/sign-up`);
  const response = await page.goto(surfacePath('auth', `/${locale}/auth/sign-up`));

  expect(response?.request().redirectedFrom()?.url()).toBe(surfacePath('auth', `/${locale}/auth/sign-up`));

  await expect(page).toHaveURL(destination);

  await expect(button(page, copy[locale].create)).toBeEnabled({ timeout: 15_000 });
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

export async function signIn(page: Page, returnTo?: string) {
  // Suppress the automatic prompt so the test controls when the passkey is requested.
  await page.goto(signInDestination('en', returnTo, true));

  await expect(page).toHaveURL(/www\.nive\.localhost:\d+\/app\/en\/passkey\/sign-in/);

  await button(page, 'Sign in').click();
}

export async function watchSyntheticPrfLeaks(page: Page, accountCeremonies?: number) {
  const canaries = ['synthetic-personal-prf-value-333', 'synthetic-household-key-data-333'];
  const encodings = canaries.flatMap((canary) => {
    const bytes = Buffer.from(canary);

    return [
      canary,
      bytes.toString('base64url'),
      bytes.toString('base64'),
      bytes.toString('hex'),
      [...bytes].join(','),
      JSON.stringify(new Uint8Array(bytes)),
    ];
  });
  const containsOutput = (value: string) => encodings.some((encoded) => value.includes(encoded));
  const checks: Promise<void>[] = [];
  const headerFailures: unknown[] = [];
  const accountPrompts: boolean[] = [];
  let leaked = false;

  await page.exposeFunction('recordAccountPrfPrompt', (requested: boolean) => accountPrompts.push(requested));

  await page.exposeFunction('recordSyntheticPrfStorage', () => {
    leaked = true;
  });

  const inspectRequest = (request: Request) => {
    leaked ||= containsOutput(request.url()) || containsOutput(request.postData() ?? '');
    checks.push(
      request.allHeaders().then(
        (values) => {
          leaked ||= containsOutput(JSON.stringify(values));
        },
        (error: unknown) => {
          headerFailures.push(error);
        },
      ),
    );
  };

  const inspectConsole = (message: ConsoleMessage) => {
    leaked ||= containsOutput(message.text());

    for (const arg of message.args()) {
      checks.push(
        arg.jsonValue().then(
          (value: unknown) => {
            leaked ||= containsOutput(JSON.stringify(value) ?? '');
          },
          () => undefined,
        ),
      );
    }
  };

  page.on('request', inspectRequest);
  page.on('console', inspectConsole);

  await page.addInitScript(
    ({ values, markers, accountOnly }) => {
      const credentials = navigator.credentials;
      const get = credentials.get.bind(credentials);
      const create = credentials.create.bind(credentials);
      const encoder = new TextEncoder();
      const view = window as unknown as {
        recordAccountPrfPrompt: (requested: boolean) => Promise<void>;
        recordSyntheticPrfStorage: () => Promise<void>;
      };
      const setItem = Storage.prototype.setItem;

      Storage.prototype.setItem = function (key, value) {
        if (markers.some((marker) => String(key).includes(marker) || String(value).includes(marker))) {
          void view.recordSyntheticPrfStorage();
        }

        return setItem.call(this, key, value);
      };

      const stubOutput = (candidate: Credential | null, first: number, second?: number) => {
        if (!(candidate instanceof PublicKeyCredential)) {
          return candidate;
        }

        const result = candidate.getClientExtensionResults.bind(candidate);

        candidate.getClientExtensionResults = () => {
          if (accountOnly) {
            return { prf: { enabled: true, results: { first: encoder.encode(values[first]) } } };
          }

          const extensions = result();
          const outputs = extensions.prf?.results;

          if (outputs?.first) {
            const original = outputs.first;

            if (original instanceof ArrayBuffer) {
              new Uint8Array(original).fill(0);
            }

            outputs.first = encoder.encode(values[first]);
          }

          if (outputs?.second && second !== undefined) {
            const original = outputs.second;

            if (original instanceof ArrayBuffer) {
              new Uint8Array(original).fill(0);
            }

            outputs.second = encoder.encode(values[second]);
          }

          return extensions;
        };

        return candidate;
      };

      credentials.create = async (options) => {
        const candidate = await create(options);

        if (accountOnly && candidate instanceof PublicKeyCredential) {
          await view.recordAccountPrfPrompt(Boolean(options?.publicKey?.extensions?.prf));
        }

        return stubOutput(candidate, 0);
      };
      credentials.get = async (options) => {
        const candidate = await get(options);
        const inputs = options?.publicKey?.extensions?.prf?.eval;
        const householdOnly = new TextDecoder().decode(inputs?.first) === 'nive.vault.prf.household.v1';

        if (accountOnly && candidate instanceof PublicKeyCredential) {
          await view.recordAccountPrfPrompt(Boolean(options?.publicKey?.extensions?.prf));
        }

        return stubOutput(candidate, householdOnly ? 1 : 0, inputs?.second ? 1 : undefined);
      };
    },
    { values: canaries, markers: encodings, accountOnly: accountCeremonies !== undefined },
  );

  return async () => {
    const session = await page.evaluate(() => JSON.stringify(sessionStorage));
    const state = await page.context().storageState({ indexedDB: true });

    page.off('request', inspectRequest);
    page.off('console', inspectConsole);

    await Promise.all(checks);

    expect(headerFailures).toEqual([]);

    if (accountCeremonies !== undefined) {
      expect(accountPrompts).toEqual(Array.from({ length: accountCeremonies }, () => false));
    }

    expect(leaked).toBe(false);
    expect(containsOutput(session)).toBe(false);
    expect(containsOutput(JSON.stringify(state))).toBe(false);
    expect(containsOutput(page.url())).toBe(false);
  };
}

export function inspectCredential(request: Request, registration: boolean, replacing = false) {
  const data = request.postDataJSON() as { response: { response: Record<string, unknown> } };

  expect(Object.keys(data).sort()).toEqual(
    replacing ? ['challengeId', 'operationId', 'response'] : ['challengeId', 'response'],
  );
  expect(Object.keys(data.response).sort()).toEqual(['id', 'rawId', 'response', 'type']);
  const fields = Object.keys(data.response.response);

  if (registration) {
    expect(fields.every((key) => ['clientDataJSON', 'attestationObject', 'transports'].includes(key))).toBe(true);
  } else {
    expect(
      fields.every((key) => ['clientDataJSON', 'authenticatorData', 'signature', 'userHandle'].includes(key)),
    ).toBe(true);
  }
}
