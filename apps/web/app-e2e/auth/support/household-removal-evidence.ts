import { setTimeout as delay } from 'node:timers/promises';

import type { Page, TestInfo } from '@playwright/test';

const routes = new Set([
  '/household',
  '/household/settings',
  '/household/settings/backup',
  '/household/settings/invitations',
  '/household/settings/people',
  '/personal',
  '/personal/accounts',
  '/vault',
  '/vault/pairing',
  '/vault/unlock',
  '/welcome',
]);

async function pageState(page: Page) {
  if (page.isClosed()) {
    return 'closed';
  }

  return Promise.race([
    page
      .evaluate(() => {
        const text = document.body?.textContent ?? '';

        return {
          locked: text.includes('Welcome back'),
          accessDenied: text.includes('This account doesn’t have access to the backup workspace.'),
          synced: Boolean(document.querySelector('[aria-label="Your data is synced"]')),
          loadedMembers: Boolean(document.querySelector('app-household-members')),
          loading: text.includes('Loading page…'),
          recoveryForm: text.includes('Your 12 words'),
        };
      })
      .catch(() => 'unavailable'),
    delay(1000, 'unavailable', { ref: false }),
  ]);
}

export function householdRemovalEvidence(info: TestInfo) {
  const started = performance.now();
  const steps: { name: string; elapsedMs: number }[] = [];
  const pages = new Map<string, { page: Page; socketErrors: number; vault429Ms: number[] }>();
  const elapsed = () => Math.round(performance.now() - started);

  return {
    mark(name: string) {
      steps.push({ name, elapsedMs: elapsed() });
    },
    watch(role: string, page: Page) {
      const record = { page, socketErrors: 0, vault429Ms: [] as number[] };

      pages.set(role, record);
      page.on('console', (message) => {
        if (message.type() === 'error' && message.text().includes('/socket.io/')) {
          record.socketErrors++;
        }
      });
      page.on('response', (response) => {
        if (response.status() === 429 && new URL(response.url()).pathname.startsWith('/api/vault/')) {
          record.vault429Ms.push(elapsed());
        }
      });
    },
    async attach() {
      const contexts = await Promise.all(
        [...pages].map(async ([role, { page, socketErrors, vault429Ms }]) => {
          const path = new URL(page.url()).pathname.replace(/^\/app\/(en|es)\//, '/');
          const state = await pageState(page);

          return {
            role,
            screen: routes.has(path) ? path : 'other',
            state,
            socketErrors,
            vault429Ms,
          };
        }),
      );

      await info.attach('household-removal-steps', {
        body: JSON.stringify({ steps, contexts }, null, 2),
        contentType: 'application/json',
      });
    },
  };
}
