import { test as base, type TestInfo } from '@playwright/test';

export { expect } from '@playwright/test';

let clientSequence = 0;

export function authSurface(info: TestInfo): URL {
  const origin: unknown = info.project.metadata['authOrigin'];

  if (typeof origin !== 'string') {
    throw new TypeError('The Playwright project must configure an auth origin');
  }

  return new URL(origin);
}

export const test = base.extend({
  extraHTTPHeaders: async ({ extraHTTPHeaders }, use, info) => {
    // Browser and API calls for one test represent one client behind the local proxy.
    const clientAddress = `198.18.${info.workerIndex}.${++clientSequence}`;

    await use({ ...extraHTTPHeaders, 'x-forwarded-for': clientAddress });
  },
});
