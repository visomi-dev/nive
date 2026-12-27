import type { APIRequestContext, Response } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { beginApproval } from './support/change-confirmation';
import {
  authClientHeaders,
  expect,
  test,
  signup,
  logout,
  requestRecoveryCode,
  submitEmailEntry,
  surfacePath,
} from './support/fixtures';

const isApprovalStatusResponse = (response: Response) =>
  new URL(response.url()).pathname === '/auth/device-approval/status' && response.ok();

async function expectRecoveryEntry(request: APIRequestContext): Promise<void> {
  for (const locale of ['en', 'es']) {
    for (const path of ['sign-in', 'sign-up', 'verify-email', 'reauthenticate']) {
      const response = await request.get(surfacePath('auth', `/${locale}/auth/${path}?returnTo=%2Fsecurity`), {
        maxRedirects: 2,
      });
      const html = await response.text();

      expect(response.url()).toBe(surfacePath('auth', `/${locale}/auth/recovery/enroll?returnTo=%2Fsecurity`));
      expect(response.status()).toBe(200);
      expect(html).toContain('<app-recovery-enroll');
    }
  }
}

test(
  'restarts replacement-password preparation without losing recovery access',
  { tag: '@recovery-codes' },
  async ({ page, context }) => {
    const email = await signup(page);

    await logout(page);

    await requestRecoveryCode(page, email, 'recovery');

    await expect(page.getByRole('heading', { name: 'Verify recovery', exact: true })).toBeVisible();

    const code = await readMailCode(email);

    await page.getByLabel('Email verification code', { exact: true }).fill(code);

    await page.getByRole('button', { name: 'Verify', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Set up a new way to sign in', exact: true })).toBeVisible();

    const session = surfacePath('auth', '/auth/session');
    const restricted = await context.request.get(session);
    const result8 = await restricted.json();

    expect(result8.access).toBe('recovery');

    await expectRecoveryEntry(context.request);

    await page.getByLabel('New password', { exact: true }).fill('Recovered synthetic password 42!');

    const firstPreparation = page.waitForResponse(
      (response) => response.url().endsWith('/auth/recovery/password') && response.request().method() === 'POST',
    );

    await page.getByRole('button', { name: 'Save password', exact: true }).click();

    const firstResponse = await firstPreparation;

    expect(firstResponse.status()).toBe(202);

    await expect(page.getByText('Verify your new password', { exact: false })).toBeVisible();

    await expect(page.getByRole('button', { name: 'Send a new code', exact: false })).toHaveCount(0);

    await expect(page.getByText('If the email doesn’t arrive', { exact: false })).toBeVisible();

    await page.getByRole('button', { name: 'Start again', exact: true }).click();

    await expect(page.getByLabel('New password', { exact: true })).toHaveValue('');

    const resumed = await context.request.get(session);
    const resumedSession = await resumed.json();

    expect(resumedSession.access).toBe('recovery');

    await page.getByLabel('New password', { exact: true }).fill('Recovered synthetic password 42!');

    const nextPreparation = page.waitForResponse(
      (response) => response.url().endsWith('/auth/recovery/password') && response.request().method() === 'POST',
    );

    await page.getByRole('button', { name: 'Save password', exact: true }).click();

    const nextResponse = await nextPreparation;

    expect(nextResponse.status()).toBe(202);

    await expect(page.getByText('Verify your new password', { exact: false })).toBeVisible();

    const factor = await readMailCode(email);

    await page.getByLabel('Verification code', { exact: true }).fill(factor);

    await page.getByRole('button', { name: 'Verify', exact: true }).click();

    await expect(page.getByRole('heading', { name: /^(Your plan|Create your vault|Create a PIN)$/ })).toBeVisible();
  },
);

test(
  'polls a new device request after cancelling one whose status response is delayed',
  { tag: '@devices' },
  async ({ page }) => {
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    const expiresAt = '2099-01-01T00:00:00Z';
    let requests = 0;
    const polled: string[] = [];
    let releaseStatus: () => void = noop;
    const delayed = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });

    await page.route('**/auth/device-approval/request', (route) =>
      route.fulfill({ status: 201, json: { requestId: ids[requests++], userCode: '001234', expiresAt } }),
    );

    await page.route('**/auth/device-approval/status', async (route) => {
      const requestId = route.request().postDataJSON().requestId as string;

      polled.push(requestId);

      if (requestId === ids[0]) {
        await delayed;

        await route.fulfill({ json: { requestId, status: 'pending', expiresAt } });
      } else {
        await route.fulfill({ json: { requestId, status: 'approved', expiresAt } });
      }
    });

    await page.route('**/auth/device-approval/cancel', (route) => route.fulfill({ status: 204 }));

    try {
      await page.goto(surfacePath('auth', '/en/auth/device-approval'));

      await submitEmailEntry(page, 'demo@example.test');

      await expect.poll(() => polled.length).toBe(1);

      await page.getByRole('button', { name: 'Cancel request', exact: true }).click();

      await expect(page.getByText('This request was canceled.', { exact: true })).toBeVisible();

      await page.getByRole('button', { name: 'Start again', exact: true }).click();

      await submitEmailEntry(page, 'demo@example.test');

      await expect(page.getByRole('button', { name: 'Continue recovery', exact: true })).toBeVisible();

      expect(polled).toEqual(ids);
      releaseStatus();

      await expect(page.getByText('Waiting for you to approve on your other device.', { exact: true })).toBeHidden();
    } finally {
      releaseStatus();
    }
  },
);

test(
  'approves another browser and grants enrollment rather than full access',
  { tag: ['@devices', '@recovery-codes'] },
  async ({ page, browser }) => {
    let authenticatedSocket = false;

    page.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname === '/socket.io/') {
        socket.on('framereceived', ({ payload }) => {
          authenticatedSocket ||= typeof payload === 'string' && payload.startsWith('40/session,{');
        });
      }
    });
    const email = await signup(page);

    await expect.poll(() => authenticatedSocket).toBe(true);

    const requesterContext = await browser.newContext({
      extraHTTPHeaders: authClientHeaders(),
      baseURL: test.info().project.use.baseURL,
    });
    const requester = await requesterContext.newPage();

    try {
      await requester.goto(surfacePath('auth', '/en/auth/device-approval'));

      await requester.bringToFront();

      const [pending] = await Promise.all([
        requester.waitForResponse(isApprovalStatusResponse),
        submitEmailEntry(requester, email),
      ]);
      const approval = await pending.json();

      expect(approval).toMatchObject({ status: 'pending' });

      await expect(
        requester.getByText('Waiting for you to approve on your other device.', { exact: true }),
      ).toBeVisible();

      const review = requester.locator('a[target="_blank"]');
      const link = await review.getAttribute('href');
      const code = await requester.locator('p.font-mono').innerText();

      expect(new URL(link!).hostname).toBe('app.nive.localhost');
      expect(link).not.toContain(code);

      await page.goto(link!);

      await beginApproval(page, { email });

      await page.getByLabel('Pairing code', { exact: true }).fill(code);

      await page.getByRole('button', { name: 'Approve request', exact: true }).click();

      await expect(page.getByText('Request approved.', { exact: true })).toBeVisible();

      await requester.bringToFront();

      await expect(requester.getByText('Request approved. Continue to set up a new sign-in method.')).toBeVisible({
        timeout: 10_000,
      });

      await requester.getByRole('button', { name: 'Continue recovery', exact: true }).click();

      await expect(requester.getByRole('heading', { name: 'Set up a new way to sign in', exact: true })).toBeVisible();

      const state = await requesterContext.request.get(surfacePath('auth', '/auth/session'));
      const result9 = await state.json();

      expect(result9.access).toBe('enrollment');

      await expectRecoveryEntry(requesterContext.request);

      const vault = await requesterContext.request.get(surfacePath('vault', '/api/auth/session'));
      const vaultSession = await vault.json();

      expect(vaultSession.access).toBe('anonymous');
    } finally {
      await requesterContext.close();
    }
  },
);

test('cancels and denies device requests without granting access', { tag: '@devices' }, async ({ page, browser }) => {
  const email = await signup(page);
  const context = await browser.newContext({
    extraHTTPHeaders: authClientHeaders(),
    baseURL: test.info().project.use.baseURL,
  });
  const requester = await context.newPage();

  try {
    await requester.goto(surfacePath('auth', '/en/auth/device-approval'));

    await submitEmailEntry(requester, email);

    await expect(
      requester.getByText('Waiting for you to approve on your other device.', { exact: true }),
    ).toBeVisible();

    await requester.getByRole('button', { name: 'Cancel request', exact: true }).click();

    await expect(requester.getByText('This request was canceled.', { exact: true })).toBeVisible();

    await requester.getByRole('button', { name: 'Start again', exact: true }).click();

    await submitEmailEntry(requester, email);

    await expect(
      requester.getByText('Waiting for you to approve on your other device.', { exact: true }),
    ).toBeVisible();

    const link = await requester.locator('a[target="_blank"]').getAttribute('href');
    const code = await requester.locator('p.font-mono').innerText();

    await page.goto(link!);

    await page.getByRole('button', { name: 'Deny request', exact: true }).click();

    await page.getByLabel('Pairing code', { exact: true }).fill(code);

    await page.getByRole('button', { name: 'Deny request', exact: true }).click();

    await expect(requester.getByText('This request was declined.', { exact: true })).toBeVisible({ timeout: 10000 });

    const state = await context.request.get(surfacePath('auth', '/auth/session'));
    const snapshot = await state.json();

    expect(snapshot.access).toBe('anonymous');

    await expect(requester.getByRole('button', { name: 'Continue recovery', exact: true })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

const noop = () => undefined;
