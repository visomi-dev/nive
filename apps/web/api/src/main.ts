#!/usr/bin/env tsx
// @nx-target-name: serve
import { createServer } from 'node:http';

import { createDatabase, type BackupObjects, type DatabaseResource } from '@visomi-stack/backend-db';
import {
  createRealtimePublisher,
  createRedisRealtimeTransport,
  createSmtp,
  smtpConfig,
  type MailTransport,
  type RealtimeTransport,
} from '@visomi-stack/backend-shared';
import { httpConnectionDrainer, initializeObservability, proxyConfiguration } from '@visomi-stack/web-backend-shared';

import packageJson from '../package.json' with { type: 'json' };

import { authConfig, createApp, createAuthentication } from './app';
import { invalidSinglePasskeySignup, singlePasskeySignupMode } from './auth/shared/config';
import type { AuthRuntime } from './auth/runtime';
import { createBackupObjects } from './db/s3-backup';

const standaloneSignupError = 'SINGLE_PASSKEY_SIGNUP must be off for the standalone API';

const observability = initializeObservability({
  service: 'web-api',
  version: packageJson.version,
  environment: process.env.NODE_ENV,
});
let database: DatabaseResource | undefined;
let mail: MailTransport | undefined;
let auth: AuthRuntime | undefined;
let realtimeTransport: RealtimeTransport | undefined;
let startupFailed = false;
let application: ReturnType<typeof createApp> | undefined;
let backupObjects: BackupObjects | undefined;

try {
  if (singlePasskeySignupMode() !== 'off') {
    throw new Error(standaloneSignupError);
  }

  if (process.env.DATABASE_URL) {
    const { GOOGLE_AUTH_CLIENT_ID: googleClientId, AUTH_TOTP_ENCRYPTION_KEY: totpKey } = process.env;
    const config = authConfig({
      origin: process.env.AUTH_ORIGIN!,
      rpId: process.env.AUTH_RP_ID!,
      secret: process.env.SESSION_SECRET!,
      googleClientId: googleClientId?.length ? googleClientId : undefined,
      totpKey: totpKey?.length ? totpKey : undefined,
    });

    const smtp = smtpConfig(process.env);

    mail = smtp ? createSmtp(smtp) : undefined;
    database = createDatabase(process.env.DATABASE_URL, () => observability.event('runtime.failed'));

    if (process.env.REALTIME_REDIS_URL) {
      realtimeTransport = createRedisRealtimeTransport(process.env.REALTIME_REDIS_URL, () =>
        observability.event('runtime.failed'),
      );
    }

    auth = createAuthentication({
      database: database.db,
      pool: database.pool,
      config,
      mail,
      ...(realtimeTransport ? { realtimePublisher: createRealtimePublisher(realtimeTransport) } : {}),
    });
  }

  backupObjects = createBackupObjects(process.env);

  application = createApp({
    observability,
    ...(backupObjects ? { backupObjects } : {}),
    ...(auth ? { auth } : {}),
    ...proxyConfiguration(process.env.AUTH_TRUST_PROXY),
  });
} catch (error) {
  if (error instanceof Error && [invalidSinglePasskeySignup, standaloneSignupError].includes(error.message)) {
    console.error(error.message);
  }

  startupFailed = true;
}

const server = createServer(application ?? createApp({ observability }));
const closeHttpConnections = httpConnectionDrainer(server);
let stopping = false;

async function stop(exitCode: number): Promise<void> {
  if (stopping) {
    return;
  }

  stopping = true;
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  const deadline = setTimeout(() => {
    observability.event('runtime.failed', 'shutdown_timeout');
    process.exit(1);
  }, 5000);
  const drain = setTimeout(closeHttpConnections, 3000);

  await new Promise<void>((resolve) => server.close(() => resolve()));

  clearTimeout(drain);
  realtimeTransport?.close();
  let databaseClosed = true;

  try {
    mail?.close();
    backupObjects?.close();
  } catch {
    databaseClosed = false;
  }

  try {
    await database?.close();
  } catch {
    databaseClosed = false;
  }

  if (!databaseClosed) {
    observability.event('runtime.failed', 'shutdown_failed');
  } else if (exitCode) {
    observability.event('runtime.failed', 'startup_failed');
  } else {
    observability.event('runtime.stopped', 'none');
  }

  const flushed = await observability.shutdown(1000);

  clearTimeout(deadline);
  process.exitCode = flushed && databaseClosed ? exitCode : 1;
}

function onSignal(): void {
  void stop(0);
}

process.once('SIGINT', onSignal);
process.once('SIGTERM', onSignal);
server.once('error', () => void stop(1));

const host = process.env.HOST ?? 'localhost';
const port = process.env.PORT === undefined ? 3000 : Number(process.env.PORT);

if (startupFailed || !Number.isInteger(port) || port < 0 || port > 65535) {
  void stop(1);
} else {
  const listen = () => {
    if (stopping) {
      return;
    }

    server.listen(port, host, () => {
      observability.event('runtime.started');

      if (process.env.NX_READY_SIGNAL_SOCKET) {
        // Nx readiness is optional for standalone execution.
        signalReadiness().catch(() => undefined);
      }
    });
  };

  if (database) {
    void database.pool
      .query('SELECT 1')
      .then(listen)
      .catch(() => stop(1));
  } else {
    listen();
  }
}

async function signalReadiness(): Promise<void> {
  const load = new Function('specifier', 'return import(specifier)') as (
    specifier: string,
  ) => Promise<{ emitReadySignal: (server: unknown) => boolean }>;
  const ready = await load('@nx/js/ready-signal');

  ready.emitReadySignal(server);
}
