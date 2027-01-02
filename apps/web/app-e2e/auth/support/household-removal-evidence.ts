import { setTimeout as delay } from 'node:timers/promises';

import type { APIResponse, Page, TestInfo } from '@playwright/test';
import { isSyncActivityRequest } from '@visomi-stack/shared-db';

import { recordRequestWindowWaits } from './request-window-evidence';

type Account = 'owner' | 'removed member' | 'survivor';

function requestKind(path: string, method: string) {
  if (!path.startsWith('/api/vault/')) {
    return 'other';
  }

  if (isSyncActivityRequest({ method, path })) {
    return 'sync activity';
  }

  if (method === 'POST' && /\/members\/[^/]+\/remove$/.test(path)) {
    return 'remove member';
  }

  if (method === 'POST' && path.endsWith('/devices/rotate')) {
    return 'rotate device roster';
  }

  return 'ordinary vault';
}

type RequestKind = ReturnType<typeof requestKind>;
type Step = {
  name: string;
  elapsedMs: number;
  requests: Partial<Record<Account, Partial<Record<RequestKind, number>>>>;
};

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
  const testStarted = performance.now();
  const relativeMs = (timestamp: number) => Math.round(timestamp - testStarted);
  const elapsed = () => relativeMs(performance.now());
  const steps: Step[] = [{ name: 'Initialize evidence', elapsedMs: 0, requests: {} }];
  const waits = recordRequestWindowWaits(info);
  const limited: { account: Account; role: string; kind: RequestKind; elapsedMs: number; retryAfterMs?: number }[] = [];
  const pages = new Map<string, { page: Page; socketErrors: number }>();

  function count(account: Account, kind: RequestKind) {
    if (kind === 'other') {
      return;
    }

    const requests = (steps.at(-1)!.requests[account] ??= {});

    requests[kind] = (requests[kind] ?? 0) + 1;
  }

  function rateLimited(account: Account, role: string, kind: RequestKind, header?: string) {
    limited.push({
      account,
      role,
      kind,
      elapsedMs: elapsed(),
      retryAfterMs: header !== undefined && /^\d+$/.test(header) ? Number(header) * 1000 : undefined,
    });
  }

  return {
    mark(name: string) {
      steps.push({ name, elapsedMs: elapsed(), requests: {} });
    },
    vaultResponse(account: Account, response: APIResponse) {
      count(account, 'ordinary vault');

      if (response.status() === 429) {
        rateLimited(account, 'direct request', 'ordinary vault', response.headers()['retry-after']);
      }
    },
    watch(account: Account, page: Page, role: string = account) {
      const record = { page, socketErrors: 0 };

      pages.set(role, record);
      page.on('console', (message) => {
        if (message.type() === 'error' && message.text().includes('/socket.io/')) {
          record.socketErrors++;
        }
      });
      page.on('request', (request) => {
        count(account, requestKind(new URL(request.url()).pathname, request.method()));
      });
      page.on('response', (response) => {
        if (response.status() !== 429) {
          return;
        }

        const kind = requestKind(new URL(response.url()).pathname, response.request().method());

        rateLimited(account, role, kind, response.headers()['retry-after']);
      });
    },
    async attach() {
      const finished = elapsed();
      const timing = {
        finishedMs: finished,
        steps: steps.map((step, index) => ({
          ...step,
          durationMs: (steps[index + 1]?.elapsedMs ?? finished) - step.elapsedMs,
        })),
        requestWindowWaits: waits.map(({ requests, started, ended, sleeps }) => ({
          requests,
          startedMs: relativeMs(started),
          endedMs: ended === undefined ? undefined : relativeMs(ended),
          sleeps: sleeps.map(({ started: sleepStarted, ended: sleepEnded, databaseMs, cooldownMs }) => ({
            startedMs: relativeMs(sleepStarted),
            endedMs: sleepEnded === undefined ? undefined : relativeMs(sleepEnded),
            databaseMs,
            cooldownMs,
          })),
        })),
        limited: [...limited],
      };
      const contexts = await Promise.all(
        [...pages].map(async ([role, { page, socketErrors }]) => {
          const path = new URL(page.url()).pathname.replace(/^\/app\/(en|es)\//, '/');
          const state = await pageState(page);

          return {
            role,
            screen: routes.has(path) ? path : 'other',
            state,
            socketErrors,
          };
        }),
      );

      await info.attach('household-removal-steps', {
        body: JSON.stringify({ ...timing, contexts }, null, 2),
        contentType: 'application/json',
      });
    },
  };
}
