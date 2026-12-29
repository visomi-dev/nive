import { join } from 'node:path';

import type { Page } from '@playwright/test';

import { beginApproval, confirmChange } from './support/change-confirmation';
import { authClientHeaders, expect, test, waitForRequestWindow } from './support/fixtures';
import { type runtimeProcess } from './support/runtime';
import { shortSignup } from './support/short-signup';

const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole('heading', { name, exact: true });
const pairingCode = (page: Page) => page.getByLabel('Código de vinculación', { exact: true });

const pendingVaultRequestsPath = '**/api/vault/pairing-requests';

async function addSecondPendingRequest(page: Page) {
  const requestId = '00000000-0000-4000-8000-000000000001';
  const origin = `**/devices/pairing/${requestId}/origin`;
  const requestedAt = new Date(Date.now() - 60_000).toISOString();
  let includeSecondRequest = true;

  await page.route(origin, (route) =>
    route.fulfill({
      json: {
        origin: {
          requestedAt,
          device: 'unknown',
          browser: 'unknown',
          os: 'unknown',
          country: null,
        },
      },
    }),
  );

  await page.route(pendingVaultRequestsPath, async (route) => {
    if (!includeSecondRequest) {
      await route.fallback();

      return;
    }

    const response = await route.fetch();
    const requests = await response.json().catch(() => null);

    if (includeSecondRequest && response.ok() && Array.isArray(requests) && requests.length === 1) {
      await route.fulfill({ response, json: [{ ...requests[0], requestId }, ...requests] });

      return;
    }

    await route.fulfill({ response });
  });

  return () => {
    // Leave the route active so it can finish an inbox read already in flight.
    includeSecondRequest = false;
  };
}

async function capture(page: Page, state: string) {
  const directory = process.env['VIS378_SCREENSHOTS_DIR'];

  if (!directory) {
    return;
  }

  for (const [width, colorScheme] of [
    [390, 'light'],
    [390, 'dark'],
    [320, 'light'],
    [1280, 'light'],
  ] as const) {
    await page.setViewportSize({ width, height: 844 });

    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });

    await page.waitForFunction(
      (dark) => Boolean(document.querySelector('main')?.closest('.dark')) === dark,
      colorScheme === 'dark',
    );

    await page.screenshot({
      path: join(directory, `${width}-${colorScheme}-${state}.png`),
      animations: 'disabled',
      style: 'app-pin-input .slot-character, #agent-review-link { color: transparent !important; }',
    });
  }

  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ colorScheme: 'light' });
}

async function terminalRequest(process: ReturnType<typeof runtimeProcess>, pairingLine: RegExp) {
  await expect.poll(() => /^Approve at: .+$/m.test(process.output())).toBe(true);

  return {
    url: /^Approve at: (.+)$/m.exec(process.output())![1],
    code: pairingLine.exec(process.output())![1],
  };
}

test('opens the guide from the plan, Menu and Home on a phone', { tag: '@onboarding-agent' }, async ({ page }) => {
  const { copy } = await shortSignup(page, 'pin', 'es', false);

  await page.setViewportSize({ width: 390, height: 844 });

  await page.getByRole('button', { name: new RegExp(copy.assistant) }).click();

  await expect(heading(page, 'Conecta tu asistente')).toBeVisible();

  await expect(button(page, 'Seguir a mano')).toBeVisible();

  await capture(page, 'plan-entry');

  await link(page, 'Terminar después').click();

  await expect(heading(page, copy.home)).toBeVisible();

  await link(page, 'Menú').first().click();

  await link(page, 'Tu asistente de IA').click();

  await expect(heading(page, 'Conecta tu asistente')).toBeVisible();

  await capture(page, 'install');

  await link(page, 'Volver al Menú').click();

  await expect(page).toHaveURL('/app/es/menu');

  await link(page, copy.home).first().click();

  await link(page, 'Continuar configuración').click();

  await button(page, 'Seguir a mano').click();

  await button(page, copy.submitPlan).click();

  await expect(heading(page, copy.home)).toBeVisible();

  await button(page, copy.add).click();

  await page.getByLabel(copy.amount, { exact: true }).fill('85');

  await button(page, copy.save).click();

  await link(page, 'Ver cómo conectarlo').click();

  await expect(heading(page, 'Conecta tu asistente')).toBeVisible();
});

test(
  'resumes both phone approvals and reports their outcomes',
  { tag: ['@onboarding-agent', '@pairing'] },
  async ({ page, baseURL, runtime }) => {
    // Four vault approval outcomes and two account reviews span several real windows.
    test.setTimeout(390_000);

    const { email, copy } = await shortSignup(page, 'pin', 'es', false);
    const local = await runtime(baseURL!);
    const codeLink = page.getByLabel('Enlace de aprobación', { exact: true });
    const reviewRequest = button(page, 'Revisar solicitud');
    const signInCommand = heading(page, 'Entra con tu asistente de IA');
    const vaultCommand = heading(page, 'Conecta tu asistente de IA');

    async function reopen(title: string) {
      // Leave room for the assistant's own requests while it waits for an answer.
      await waitForRequestWindow(20);

      await page.reload();

      await expect(heading(page, 'Hola de nuevo')).toBeVisible();

      await page.getByRole('main').getByLabel(copy.pin, { exact: true }).fill('048261');

      await expect(heading(page, title)).toBeVisible({ timeout: 35_000 });
    }

    async function openVaultReview(url: string, pasteLink: (url: string) => Promise<void>, requestCount: number) {
      const guide = page.locator('app-agent-setup');
      const pending = guide.getByRole('list', { name: 'Solicitudes de bóveda pendientes' });

      await expect(pending).toBeVisible({ timeout: 35_000 });

      await expect(pairingCode(page)).toHaveCount(0);

      await expect(button(page, 'Aprobar este dispositivo')).toHaveCount(0);

      await reopen('Abre la solicitud de bóveda');

      await expect(pending.getByRole('link', { name: 'Revisar solicitud', exact: true })).toHaveCount(requestCount);

      await expect(pending.locator('time')).toHaveCount(requestCount);

      await capture(page, requestCount > 1 ? 'vault-requests-multiple' : 'vault-link');

      await pasteLink(url);

      await expect(pairingCode(page)).toBeVisible();

      await expect(page).toHaveURL(
        (value) => value.pathname === '/app/es/welcome/agent' && [...value.searchParams.keys()].join() === 'requestId',
      );
    }

    await page.setViewportSize({ width: 390, height: 844 });

    await linkFromPlan();

    await reopen('Conecta tu asistente');

    await link(page, 'Obtener un código de vinculación').click();

    await expect(signInCommand).toBeVisible();

    await capture(page, 'account-command');

    await page.reload();

    await expect(heading(page, 'Hola de nuevo')).toBeVisible();

    await capture(page, 'locked');

    await page.getByRole('main').getByLabel(copy.pin, { exact: true }).fill('048261');

    await expect(signInCommand).toBeVisible();

    await capture(page, 'resumed');

    await link(page, 'Ya tengo el código de la cuenta').click();

    await reopen('Abre la solicitud de cuenta');

    await expect(
      page.getByText('Si usas tu teléfono, envíate el enlace para pegarlo aquí.', { exact: true }),
    ).toBeVisible();

    await capture(page, 'account-link');

    await reviewAccount(async (review, code, login) => {
      await button(review, 'Aprobar solicitud').click();

      await expect(button(review, 'Confirmar cambio')).toBeVisible();

      await capture(review, 'account-confirm');

      await confirmChange(review, { email }, 'es');

      await expect(pairingCode(review)).toBeVisible();

      await capture(review, 'account-code');

      await pairingCode(review).fill(code === '000000' ? '111111' : '000000');

      await button(review, 'Aprobar solicitud').click();

      await expect(review.getByText(/No pudimos confirmar el código/)).toBeVisible();

      await capture(review, 'wrong-code');

      await button(review, 'Cancelar').click();

      await button(review, 'Rechazar solicitud').click();

      await pairingCode(review).fill(code);

      await button(review, 'Rechazar solicitud').click();

      await expect(review.getByRole('status').filter({ hasText: 'Rechazaste la solicitud.' })).toBeVisible();

      await capture(review, 'account-denied');

      await expect.poll(() => login.output().includes('Sign-in denied.')).toBe(true);
    });

    await reviewAccount(async (review, code, login) => {
      await beginApproval(review, { email }, 'es');

      await pairingCode(review).fill(code);

      await button(review, 'Aprobar solicitud').click();

      await login.success();

      await review.reload();

      await expect(review.getByText('La solicitud de cuenta ya está aprobada.', { exact: true })).toBeVisible();

      await expect(link(review, 'Volver a tu asistente de IA')).toBeVisible();

      await expect(review.getByText(/pide otro código en tu computadora/)).toHaveCount(0);

      await capture(review, 'account-approved');
    });

    await expect(vaultCommand).toBeVisible({ timeout: 35_000 });

    await capture(page, 'vault-command');

    await reopen('Conecta tu asistente de IA');

    const clearSecondRequest = await addSecondPendingRequest(page);

    await reviewVault(
      async () => {
        await button(page, 'Rechazar solicitud').click();

        await expect(page.getByText(/Rechazaste la solicitud/)).toBeVisible();

        await capture(page, 'vault-denied');

        clearSecondRequest();

        await link(page, 'Volver a la configuración de la bóveda').click();
      },
      { requestCount: 2 },
    );

    await reviewVault(
      async ({ code }) => {
        const wrongCode = String((Number(code) + 1) % 100_000_000).padStart(8, '0');

        await submitVaultCode(wrongCode);

        await expect(page.getByText(/No pudimos confirmar el código/)).toBeVisible({ timeout: 30_000 });

        await capture(page, 'vault-wrong-code');

        await link(page, 'Volver a la configuración de la bóveda').click();
      },
      { openRequest: pasteApprovalLink },
    );

    await page.clock.install();

    await reviewVault(async () => {
      await page.clock.fastForward(240_000);

      await page.keyboard.press('Tab');

      await page.clock.fastForward(61_000);

      await expect(page.getByText(/La solicitud venció/)).toBeVisible();

      await expect(pairingCode(page)).toHaveCount(0);

      await expect(page.getByText('No se pudo comprobar tu configuración.', { exact: false })).toHaveCount(0);

      await capture(page, 'vault-expired');

      await page.clock.setSystemTime(Date.now());

      await link(page, 'Volver a la configuración de la bóveda').click();
    });

    await reviewVault(
      async ({ code }, process) => {
        await submitVaultCode(code);

        await process.success();
      },
      { vaultRequests: 40 },
    );

    const ready = 'Tu asistente está listo';

    await expect(heading(page, ready)).toBeVisible({ timeout: 35_000 });

    await reopen(ready);

    await expect(page.getByText('En este teléfono', { exact: true })).toBeVisible();

    await expect(page.getByText(/En tu computadora, pregúntale/)).toBeVisible();

    await capture(page, 'ready');

    await link(page, 'Ir a Inicio').click();

    await expect(page).toHaveURL('/app/es/home');

    async function reviewAccount(
      perform: (review: Page, code: string, login: ReturnType<typeof runtimeProcess>) => Promise<void>,
    ) {
      const login = local.process(['login', '--email', email]);

      try {
        const account = await terminalRequest(login, /^Pairing code: (\d{6})$/m);

        await codeLink.fill(account.url);

        const [review] = await Promise.all([page.waitForEvent('popup'), reviewRequest.click()]);

        try {
          await expect(button(review, 'Aprobar solicitud')).toBeVisible();

          await review.reload();

          await expect(button(review, 'Aprobar solicitud')).toBeVisible();

          await capture(review, 'account-review');

          await perform(review, account.code, login);
        } finally {
          await review.close();
        }
      } finally {
        login.child.kill();
      }
    }

    async function openLatestRequest() {
      await page
        .getByRole('list', { name: 'Solicitudes de bóveda pendientes' })
        .getByRole('link', { name: 'Revisar solicitud', exact: true })
        .last()
        .click();
    }

    async function pasteApprovalLink(url: string) {
      await page.getByText('¿No aparece? Pega el enlace', { exact: true }).click();

      await expect(codeLink).toBeVisible();

      await capture(page, 'vault-link-fallback');

      await codeLink.fill(url);

      await reviewRequest.click();
    }

    async function reviewVault(
      perform: (
        request: { url: string; code: string },
        runtimeJoin: ReturnType<typeof runtimeProcess>,
      ) => Promise<void>,
      {
        openRequest = openLatestRequest,
        requestCount = 1,
        vaultRequests = 28,
      }: { openRequest?: (url: string) => Promise<void>; requestCount?: number; vaultRequests?: number } = {},
    ) {
      await page.setExtraHTTPHeaders(authClientHeaders());

      await waitForRequestWindow(vaultRequests);

      const runtimeJoin = local.command(['join']);

      try {
        await runtimeJoin.respond('New vault PIN: ', '208146');

        await runtimeJoin.respond('Confirm new vault PIN: ', '208146');

        const request = await terminalRequest(runtimeJoin, /^Vault pairing code: (\d{8})$/m);

        await openVaultReview(request.url, openRequest, requestCount);

        await reopen('Aprueba el acceso a tu bóveda');

        await expect(pairingCode(page)).toBeVisible();

        const details = page.locator('app-pairing-request-details');

        await expect(details.locator('[appUI="alert"]').locator('strong, p')).toHaveText([
          'Nive nunca te pedirá este código.',
          'Aprueba solo si acabas de hacer esta solicitud.',
        ]);

        await expect(details.locator('dt')).toHaveText(['Dispositivo', 'Hora de la solicitud']);

        await expect(details.getByText('Desconocido', { exact: true })).toBeVisible();

        await capture(page, 'vault-review');

        await perform(request, runtimeJoin);
      } finally {
        runtimeJoin.child.kill();
      }
    }

    async function submitVaultCode(code: string) {
      // The assistant and the phone spend the same account budget while they verify the code.
      await waitForRequestWindow(28);

      await pairingCode(page).fill(code);

      await page.getByLabel(copy.pin, { exact: true }).fill('048261');

      await button(page, 'Aprobar este dispositivo').click();
    }

    async function linkFromPlan() {
      await page.getByRole('button', { name: new RegExp(copy.assistant) }).click();

      await expect(heading(page, 'Conecta tu asistente')).toBeVisible();

      await link(page, 'Terminar después').click();

      await link(page, 'Menú').first().click();

      await link(page, 'Tu asistente de IA').click();

      await expect(heading(page, 'Conecta tu asistente')).toBeVisible();
    }
  },
);

test(
  'updates the open account review when its request ends',
  { tag: ['@onboarding-agent', '@devices'] },
  async ({ page, baseURL, runtime }) => {
    test.slow();

    const { email } = await shortSignup(page, 'pin', 'es', false);
    const local = await runtime(baseURL!);

    await openAccount(async (review, login) => {
      login.child.kill('SIGINT');

      await login.finished;

      await expect(review.getByText('Se canceló la solicitud.', { exact: true })).toBeVisible({ timeout: 15_000 });

      await expect(review.getByText(/pide otro código en tu computadora/)).toBeVisible();
    });

    await openAccount(async (review) => {
      await review.clock.fastForward(601_000);

      await expect(review.getByText('La solicitud venció.', { exact: true })).toBeVisible();

      await expect(review.getByText(/pide otro código en tu computadora/)).toBeVisible();

      await capture(review, 'account-expired');
    });

    await openAccount(async (review, login) => {
      const otherTab = await review.context().newPage();

      try {
        await otherTab.goto(review.url());

        const { code } = await terminalRequest(login, /^Pairing code: (\d{6})$/m);

        await beginApproval(otherTab, { email }, 'es');

        await pairingCode(otherTab).fill(code);

        await button(otherTab, 'Aprobar solicitud').click();

        await login.success();

        await expect(review.getByText('La solicitud de cuenta ya está aprobada.', { exact: true })).toBeVisible({
          timeout: 15_000,
        });

        await expect(link(review, 'Volver a tu asistente de IA')).toBeVisible();

        await expect(review.getByText(/pide otro código en tu computadora/)).toHaveCount(0);
      } finally {
        await otherTab.close();
      }
    });

    async function openAccount(perform: (review: Page, login: ReturnType<typeof runtimeProcess>) => Promise<void>) {
      const login = local.process(['login', '--email', email]);
      const review = await page.context().newPage();

      try {
        const account = await terminalRequest(login, /^Pairing code: (\d{6})$/m);
        const url = new URL(account.url);

        url.pathname = '/app/es/security/devices/review';

        await review.clock.install();

        await review.goto(url.toString());

        await expect(button(review, 'Aprobar solicitud')).toBeVisible();

        await perform(review, login);

        await expect(button(review, 'Aprobar solicitud')).toHaveCount(0);
      } finally {
        login.child.kill();

        await review.close();
      }
    }
  },
);
