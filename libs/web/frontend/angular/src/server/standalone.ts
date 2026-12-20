import { createServer } from 'node:http';

import type { createAngularApp } from './angular';

import { httpConnectionDrainer, initializeObservability, proxyConfiguration } from '@visomi-stack/web-backend-shared';

export function startStandalone(
  createApp: (options: Parameters<typeof createAngularApp>[2]) => ReturnType<typeof createAngularApp>,
  defaultPort: number,
): void {
  const telemetry = initializeObservability({
    service: 'web-app',
    version: process.env['APP_VERSION'] ?? 'unknown',
    environment: process.env['NODE_ENV'],
  });
  const server = createServer();
  const closeHttpConnections = httpConnectionDrainer(server);
  let stopping = false;

  async function stop(exitCode: number): Promise<void> {
    if (stopping) {
      return;
    }

    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 5000);
    const drain = setTimeout(closeHttpConnections, 3000);

    await new Promise<void>((resolve) => server.close(() => resolve()));

    clearTimeout(drain);

    const flushed = await telemetry.shutdown(1000);

    clearTimeout(deadline);
    process.exitCode = flushed ? exitCode : 1;
  }

  process.once('SIGTERM', () => void stop(0));
  process.once('SIGINT', () => void stop(0));
  server.once('error', () => void stop(1));

  async function start(): Promise<void> {
    const port = Number(process.env['PORT'] ?? defaultPort);

    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('app_configuration_invalid');
    }

    if (stopping) {
      return;
    }

    server.on(
      'request',
      createApp({ observability: telemetry, ...proxyConfiguration(process.env['AUTH_TRUST_PROXY']) }),
    );

    server.listen(port, process.env['HOST'] ?? '127.0.0.1');
  }

  void start().catch(() => void stop(1));
}
