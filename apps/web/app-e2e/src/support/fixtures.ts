import { test as base } from '@playwright/test';

export { expect } from '@playwright/test';

let clientSequence = 0;

export const test = base.extend({
  extraHTTPHeaders: async ({ extraHTTPHeaders }, use, info) => {
    // Browser and API calls for one test represent one client behind the local proxy.
    const clientAddress = `198.18.${info.workerIndex}.${++clientSequence}`;

    await use({ ...extraHTTPHeaders, 'x-forwarded-for': clientAddress });
  },
});
