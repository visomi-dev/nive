import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import { expect, type Page } from '@playwright/test';

import { waitForAppShellPrefetch } from '../../support/app-worker';

export const entry = '/app/es/passkey/sign-in';
export const passwordEntry = '/app/es/auth/sign-in/password';
const scope = '/app/es/';
const shellPath = `${scope}index.csr.html`;
const folder = join(workspaceRoot, 'dist/apps/web/app/browser/es');
const mime: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};
const anonymous = {
  csrfToken: 'synthetic',
  authenticated: false,
  user: null,
  access: 'anonymous',
  method: null,
  nextStep: null,
};
const providers = { passkey: true, password: true, google: { enabled: false, clientId: null }, totp: true };

type Manifest = { timestamp: number; index: string; hashTable: Record<string, string> };

export async function serveAppUpdate() {
  const [source, manifestFile] = await Promise.all([
    readFile(join(folder, 'index.csr.html'), 'utf8'),
    readFile(join(folder, 'ngsw.json'), 'utf8'),
  ]);
  const manifest = JSON.parse(manifestFile) as Manifest;

  // Keep the real generated manifest and app assets. Only the document marker and its hash differ by release.
  const release = (version: 'one' | 'two', timestamp: number) => {
    const shell = source.replace('<head>', `<head><meta name="fixture-release" content="${version}">`);
    const hash = createHash('sha1').update(shell).digest('hex');

    return {
      shell,
      manifest: { ...manifest, timestamp, hashTable: { ...manifest.hashTable, [manifest.index]: hash } },
    };
  };

  const one = release('one', manifest.timestamp);
  const two = release('two', manifest.timestamp + 1);
  let deployed = one;
  let cachedNavigation = false;

  const send = async (request: IncomingMessage, response: ServerResponse) => {
    const { pathname } = new URL(request.url!, 'http://127.0.0.1');

    response.setHeader('Cache-Control', 'no-store');

    if (pathname === `${scope}ngsw.json`) {
      response.writeHead(200, { 'Content-Type': mime['.json'] }).end(JSON.stringify(deployed.manifest));

      return;
    }

    if (pathname === entry || pathname === passwordEntry || pathname === shellPath) {
      if (cachedNavigation && pathname === entry) {
        request.socket.destroy();

        return;
      }

      response.writeHead(200, { 'Content-Type': mime['.html'] }).end(deployed.shell);

      return;
    }

    if (pathname === '/api/auth/session' || pathname === '/api/auth/providers') {
      const data = pathname.endsWith('/session') ? anonymous : providers;

      response.writeHead(200, { 'Content-Type': mime['.json'] }).end(JSON.stringify(data));

      return;
    }

    const worker = pathname === `${scope}app-shell-worker.js` || pathname === `${scope}ngsw-worker.js`;

    if (!pathname.startsWith(scope) || (!(pathname in deployed.manifest.hashTable) && !worker)) {
      response.writeHead(404).end();

      return;
    }

    const data = await readFile(join(folder, pathname.slice(scope.length)));

    response.writeHead(200, { 'Content-Type': mime[extname(pathname)] ?? 'application/octet-stream' }).end(data);
  };
  const server = createServer((request, response) => {
    void send(request, response).catch(() => response.writeHead(404).end());
  });

  server.listen(0, '127.0.0.1');

  await once(server, 'listening');

  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    deploy: (useCachedNavigation = false) => {
      deployed = two;
      cachedNavigation = useCachedNavigation;
    },
    close: async () => {
      const closed = once(server, 'close');

      server.close();
      server.closeAllConnections();

      await closed;
    },
  };
}

export async function openWorkerApp(page: Page, url: string, heading: string, action: string): Promise<void> {
  await page.clock.install();

  await page.goto(url);

  await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();

  await expect(page.getByRole('button', { name: action, exact: true })).toBeEnabled();

  await waitForAppShellPrefetch(page, 'es');

  await expect(page.getByRole('button', { name: action, exact: true })).toBeEnabled();

  await expect(releaseMarker(page)).toHaveAttribute('content', 'one');
}

export function releaseMarker(page: Page) {
  return page.locator('meta[name=fixture-release]');
}

export async function returnToForeground(page: Page): Promise<void> {
  await page.clock.fastForward(1_500);

  // Headless tabs do not reproduce OS suspension. Deliver a visibility transition to the real app and worker.
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
  });
}
