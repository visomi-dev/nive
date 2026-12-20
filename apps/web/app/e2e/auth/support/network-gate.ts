import { existsSync } from 'node:fs';
import { IncomingMessage, Server } from 'node:http';
import { join } from 'node:path';

export const offlineBrowserCookie = 'nive-e2e-offline';

export function offlineGatePath(directory: string, marker: string): string {
  return join(directory, `network-offline-${marker}`);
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
