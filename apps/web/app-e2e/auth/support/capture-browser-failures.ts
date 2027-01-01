import { unlink, writeFile } from 'node:fs/promises';

import type { Browser, BrowserContext, ConsoleMessage, Page, Response, TestInfo } from '@playwright/test';
import { isSyncActivityRequest } from '@visomi-stack/shared-db';

import { installVaultReturnHistory } from './vault-return-history';

const vaultRetryAt = new WeakMap<TestInfo, number>();

export function remainingVaultCooldown(info: TestInfo): number {
  return Math.max(0, (vaultRetryAt.get(info) ?? 0) - Date.now());
}

export async function captureBrowserFailures(browser: Browser, run: () => Promise<void>, info: TestInfo) {
  const contexts = new Set<BrowserContext>();
  const pageNumbers = new Map<Page, number>();
  const errors: string[] = [];
  let limitedResponses = 0;
  const countLimited = (response: Response) => {
    if (response.status() !== 429) {
      return;
    }

    limitedResponses++;

    const path = new URL(response.url()).pathname;

    if (!path.startsWith('/api/vault/') || isSyncActivityRequest({ method: response.request().method(), path })) {
      return;
    }

    // The browser can still be waiting after the database window itself expires.
    const header = response.headers()['retry-after'];
    const delay = header !== undefined && /^\d+$/.test(header) ? Number(header) * 1000 : 60_000;

    vaultRetryAt.set(info, Math.max(vaultRetryAt.get(info) ?? 0, Date.now() + delay));
  };
  const record = (message: ConsoleMessage) => {
    const page = message.page();

    if (message.type() !== 'error' || !page) {
      return;
    }

    const number = pageNumbers.get(page) ?? pageNumbers.size + 1;

    pageNumbers.set(page, number);
    // Capture text from synthetic journeys without fetching console arguments or network payloads.
    errors.push(`[Page ${number}] ${message.text()}`);
  };
  const observe = (context: BrowserContext) => {
    contexts.add(context);
    context.on('console', record);
    context.on('response', countLimited);
    void context.addInitScript(installVaultReturnHistory).catch(() => undefined);
  };

  browser.on('context', observe);

  try {
    await run();
  } finally {
    browser.off('context', observe);
    for (const context of contexts) {
      context.off('console', record);
      context.off('response', countLimited);
    }

    if (info.status !== 'skipped' && info.status !== info.expectedStatus) {
      await info.attach('http-429-count', { body: String(limitedResponses), contentType: 'text/plain' });
    }

    if (info.status !== 'skipped' && info.status !== info.expectedStatus && errors.length > 0) {
      const path = info.outputPath('browser-console-errors.txt');

      await writeFile(path, `${errors.join('\n')}\n`);

      await info.attach('browser-console-errors', { path, contentType: 'text/plain' });

      await unlink(path);
    }
  }
}
