import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { IncomingMessage, Server } from 'node:http';
import { join } from 'node:path';

import type { BrowserContext } from '@playwright/test';

export const offlineBrowserCookie = 'nive-e2e-offline';

export function offlineGatePath(directory: string, marker: string): string {
  return join(directory, `network-offline-${marker}`);
}

export async function disconnectBrowser(context: BrowserContext, browserName: string, baseURL: string) {
  if (browserName !== 'firefox') {
    await context.setOffline(true);

    return () => context.setOffline(false);
  }

  // Firefox's service worker can bypass Playwright's offline emulation.
  const marker = randomBytes(16).toString('hex');
  const gate = offlineGatePath(process.env['E2E_TELEMETRY_DIR']!, marker);

  await context.addCookies([{ name: offlineBrowserCookie, value: marker, url: baseURL, httpOnly: true }]);

  await writeFile(gate, '');

  return () => unlink(gate);
}

const directory = process.env['E2E_OFFLINE_GATE_DIR'];

if (directory) {
  const emit = Server.prototype.emit;
  const cookie = new RegExp(`(?:^|;\\s*)${offlineBrowserCookie}=([a-f0-9]{32})(?:;|$)`);

  // Firefox forwards same-origin cookies from its service worker without a custom browser preference.
  Server.prototype.emit = function (event: string | symbol, ...args: unknown[]): boolean {
    const [request] = args;

    if (event === 'request' && request instanceof IncomingMessage && request.headers.cookie) {
      const marker = cookie.exec(request.headers.cookie)?.[1];

      if (marker && existsSync(offlineGatePath(directory, marker))) {
        request.socket.destroy();

        return false;
      }
    }

    return Reflect.apply(emit, this, [event, ...args]);
  };
}
