import { unlink, writeFile } from 'node:fs/promises';

import { test, type Page } from '@playwright/test';

type HistoryPosition = { pathname: string | null; length: number; index?: number };
type HistoryEntry = { index: number; pathname: string | null };
type HistoryEvent = HistoryPosition & {
  action: 'pushState' | 'replaceState' | 'go' | 'popstate';
  elapsedMs: number;
  delta?: number;
  entries?: HistoryEntry[];
};

type HistoryWindow = Window & {
  e2eVaultReturnHistory?: () => {
    events: HistoryEvent[];
    current: HistoryPosition & { entries?: HistoryEntry[] };
  };
};

export function installVaultReturnHistory() {
  const view = window as HistoryWindow;

  if (window !== window.top || !location.hostname.endsWith('.nive.localhost') || view.e2eVaultReturnHistory) {
    return;
  }

  const storageKey = 'e2e-vault-return-history';
  const limit = 24;
  let events: HistoryEvent[] = [];

  try {
    const saved = sessionStorage.getItem(storageKey);

    if (saved) {
      events = (JSON.parse(saved) as HistoryEvent[]).slice(-limit);
    }
  } catch {
    // Storage can be unavailable in a browser context.
  }

  const elapsedBeforeReload = events.at(-1)?.elapsedMs ?? 0;
  const started = performance.now();
  const vaultRoute = /^vault(?:\/(?:unlock|pairing|delete))?$/;
  const personalRoute = /^personal(?:\/accounts(?:\/(?:add|detail))?)?$/;
  const otherRoute = /^(?:home|welcome|menu|security(?:\/vaults)?)$/;
  const pathname = (path: string) => {
    // Keep static routes relevant to the return journey. Other paths can contain identifiers.
    const route = /^\/app\/(?:en|es)\/(.*)$/.exec(path)?.[1] ?? '';

    return vaultRoute.test(route) || personalRoute.test(route) || otherRoute.test(route) ? path : null;
  };
  const position = () => ({
    pathname: pathname(location.pathname),
    length: history.length,
    index: window.navigation?.currentEntry?.index,
  });
  const entries = (index: number | undefined) => {
    if (index === undefined || index < 0) {
      return;
    }

    return window.navigation
      ?.entries()
      .slice(Math.max(0, index - 4), index + 4)
      .map((entry) => ({
        index: entry.index,
        pathname: entry.url ? pathname(new URL(entry.url).pathname) : null,
      }));
  };
  const record = (action: HistoryEvent['action'], delta?: number) => {
    try {
      const current = position();

      events.push({
        ...current,
        action,
        elapsedMs: Math.round(elapsedBeforeReload + performance.now() - started),
        ...(action === 'go' ? { delta, entries: entries(current.index) } : {}),
      });

      if (events.length > limit) {
        events.shift();
      }
    } catch {
      // History access can fail as a document closes. The native operation already ran.
    }
  };

  for (const action of ['pushState', 'replaceState', 'go'] as const) {
    const native = History.prototype[action];

    History.prototype[action] = function (this: History, ...args: unknown[]) {
      Reflect.apply(native, this, args);

      const [delta = 0] = args;

      record(action, typeof delta === 'number' ? delta : undefined);
    };
  }

  window.addEventListener('popstate', () => record('popstate'));
  window.addEventListener('pagehide', () => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(events));
    } catch {
      // The in-memory recorder still works when storage is unavailable.
    }
  });
  view.e2eVaultReturnHistory = () => {
    const current = position();

    return { events, current: { ...current, entries: entries(current.index) } };
  };
}

export async function attachVaultReturnHistory(page: Page): Promise<void> {
  const history = await page.evaluate(() => (window as HistoryWindow).e2eVaultReturnHistory?.());
  const info = test.info();
  const path = info.outputPath('vault-return-history.json');

  await writeFile(path, JSON.stringify(history ?? { unavailable: true }, null, 2));

  try {
    await info.attach('vault-return-history', { path, contentType: 'application/json' });
  } finally {
    await unlink(path);
  }
}
