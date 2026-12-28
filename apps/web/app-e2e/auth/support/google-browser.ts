import type { Page } from '@playwright/test';

import { expect, surfacePath } from './fixtures';

export async function redirectGoogle(page: Page, subject: string, mailbox = false) {
  await page.route(/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/, async (route) => {
    const parameters = new URL(route.request().url()).searchParams;
    const callback = surfacePath('auth', '/api/auth/google/callback');
    const nonce = parameters.get('nonce');
    const state = parameters.get('state');
    const challenge = parameters.get('code_challenge');
    const code = `${mailbox ? 'synthetic-email' : 'synthetic'}.${challenge}.${nonce}.${subject}`;

    expect(Object.fromEntries(parameters)).toEqual({
      client_id: 'nive-e2e-synthetic.apps.googleusercontent.com',
      redirect_uri: callback,
      response_type: 'code',
      scope: 'openid email',
      prompt: 'select_account',
      hl: expect.stringMatching(/^(en|es)$/),
      nonce: expect.stringMatching(/^[\w-]{43}$/),
      state: expect.stringMatching(/^[\w-]{36}\.[\w-]{43}$/),
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: 'S256',
    });
    const headers = await route.request().allHeaders();

    expect(headers['referer']).toBeUndefined();

    await route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><title>Synthetic provider</title>
        <a href="${callback}?state=${state}&amp;code=${code}">Choose account</a>
        <a href="${callback}?state=${state}&amp;error=access_denied">Cancel</a>
        <a href="${callback}?state=wrong&amp;code=${code}">Wrong state</a>`,
    });
  });
}
