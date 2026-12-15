import type { Page, Request } from '@playwright/test';

export function requests(page: Page) {
  const observed: { path: string; method: string; payload: unknown; status?: number }[] = [];
  const records = new WeakMap<Request, (typeof observed)[number]>();

  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;

    if (!path.startsWith('/telemetry/')) {
      return;
    }

    const record = { path, method: request.method(), payload: request.postDataJSON() };

    records.set(request, record);
    observed.push(record);
  });
  page.on('response', (response) => {
    const record = records.get(response.request());

    if (record) {
      record.status = response.status();
    }
  });

  return observed;
}
