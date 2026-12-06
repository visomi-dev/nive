import { existsSync } from 'node:fs';
import { IncomingMessage, Server } from 'node:http';

const gate = process.env['E2E_OFFLINE_GATE'];

export const offlineReloadUserAgentSuffix = ' NiveOfflineReloadE2E';

if (gate) {
  const emit = Server.prototype.emit;

  // Other auth workers share the origin and must keep their network access.
  Server.prototype.emit = function (event: string | symbol, ...args: unknown[]): boolean {
    const [request] = args;

    if (
      event === 'request' &&
      request instanceof IncomingMessage &&
      request.headers['user-agent']?.endsWith(offlineReloadUserAgentSuffix) &&
      existsSync(gate)
    ) {
      request.socket.destroy();

      return false;
    }

    return Reflect.apply(emit, this, [event, ...args]);
  };
}
