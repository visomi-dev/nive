#!/usr/bin/env tsx
// @nx-target-name: serve
import { createServer } from 'node:http';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createDatabase, type BackupObjects, type DatabaseResource } from '@visomi-stack/backend-db';
import {
  createMemoryRealtimeTransport,
  createRealtimePublisher,
  createRedisRealtimeTransport,
  createSmtp,
  smtpConfig,
  subscribeRealtime,
  type MailTransport,
  type RealtimeRuntime,
} from '@visomi-stack/backend-shared';
import {
  browserAssets,
  createBrowserTelemetry,
  createVisitAnalytics,
  httpConnectionDrainer,
  initializeObservability,
  proxyConfiguration,
} from '@visomi-stack/web-backend-shared';

import packageJson from '../package.json' with { type: 'json' };

import { loadApi } from './api-module';
import type { ApiModule, EmbeddedAuthentication } from './api-module';
import { createGatewayApp } from './app';
import { loadSite } from './site-module';
import { loadApplication } from './application-module';
import { loadRealtime } from './realtime-module';
import { webOrigins, type WebOrigins } from './web-origins';

import { stackVisitPages } from '@visomi-stack/web-shared-observability';

const observability = initializeObservability({
  service: 'web-gateway',
  version: packageJson.version,
  environment: process.env.NODE_ENV,
});
let database: DatabaseResource | undefined;
let backupObjects: BackupObjects | undefined;
let mail: MailTransport | undefined;
let auth: EmbeddedAuthentication | undefined;
let realtime: RealtimeRuntime | undefined;
let realtimeTransport = createMemoryRealtimeTransport();
const server = createServer();
const closeHttpConnections = httpConnectionDrainer(server);
let stopping = false;
let browserTelemetry: ReturnType<typeof createBrowserTelemetry> | undefined;
let visits: ReturnType<typeof createVisitAnalytics> | undefined;

async function stop(exitCode: number): Promise<void> {
  if (stopping) {
    return;
  }

  stopping = true;
  const deadline = setTimeout(() => {
    observability.event('runtime.failed', 'shutdown_timeout');
    process.exit(1);
  }, 5000);
  const drain = setTimeout(closeHttpConnections, 3000);

  let listenerClosed = true;

  realtimeTransport.close();

  try {
    if (realtime) {
      await realtime.close();
    } else {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } catch {
    listenerClosed = false;
  }

  clearTimeout(drain);
  let databaseClosed = closeAdapters();

  try {
    await database?.close();
  } catch {
    databaseClosed = false;
  }

  if (!listenerClosed || !databaseClosed) {
    observability.event('runtime.failed', 'shutdown_failed');
  } else if (exitCode) {
    observability.event('runtime.failed', 'startup_failed');
  } else {
    observability.event('runtime.stopped', 'none');
  }

  const flushed = await observability.shutdown(1000);

  clearTimeout(deadline);
  process.exitCode = flushed && listenerClosed && databaseClosed ? exitCode : 1;
}

function closeAdapters(): boolean {
  try {
    browserTelemetry?.close();
    visits?.close();
    mail?.close();
    backupObjects?.close();

    return true;
  } catch {
    return false;
  }
}

function onSignal(): void {
  void stop(0);
}

// Keep the handlers active while shutdown drains connections and flushes telemetry.
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);
server.once('error', () => void stop(1));

const host = process.env.HOST ?? 'localhost';
const port = process.env.PORT === undefined ? 3000 : Number(process.env.PORT);

async function configureAuthentication(api: ApiModule, databaseUrl: string, origins: WebOrigins): Promise<void> {
  if (process.env.REALTIME_REDIS_URL) {
    realtimeTransport = createRedisRealtimeTransport(process.env.REALTIME_REDIS_URL, () =>
      observability.event('runtime.failed'),
    );
  }

  const { GOOGLE_AUTH_CLIENT_ID: googleClientId, AUTH_TOTP_ENCRYPTION_KEY: totpKey } = process.env;
  const config = api.authConfig({
    origin: origins.vault,
    authOrigin: origins.auth,
    appOrigin: origins.app,
    siteOrigin: origins.site,
    rpId: process.env.AUTH_RP_ID!,
    secret: process.env.SESSION_SECRET!,
    googleClientId: googleClientId?.length ? googleClientId : undefined,
    totpKey: totpKey?.length ? totpKey : undefined,
  });

  const smtp = smtpConfig(process.env);

  mail = smtp ? createSmtp(smtp) : undefined;
  database = createDatabase(databaseUrl, () => observability.event('runtime.failed'));
  auth = api.createAuthentication({
    database: database.db,
    pool: database.pool,
    config,
    mail,
    realtimePublisher: createRealtimePublisher(realtimeTransport),
  });

  await database.pool.query('SELECT 1');
}

function resolveEntry(configured: string | undefined, fallback: string): URL {
  return configured ? pathToFileURL(resolvePath(configured)) : new URL(fallback, import.meta.url);
}

function configureApplication({
  api,
  site,
  accountAngular,
  authAngular,
  vaultAngular,
  origins,
  siteAssets,
  passkeyEntry,
}: {
  api: ApiModule;
  site: Awaited<ReturnType<typeof loadSite>>;
  accountAngular: Awaited<ReturnType<typeof loadApplication>>;
  authAngular: Awaited<ReturnType<typeof loadApplication>>;
  vaultAngular: Awaited<ReturnType<typeof loadApplication>>;
  origins: WebOrigins;
  siteAssets: Awaited<ReturnType<typeof browserAssets>> | undefined;
  passkeyEntry: boolean;
}) {
  browserTelemetry = createBrowserTelemetry({
    observability,
    assets: siteAssets ? { 'web-site': siteAssets } : {},
    origin: origins.site,
  });

  visits = createVisitAnalytics({
    enabled: true,
    pool: database?.pool,
    site: 'visomi-stack',
    origin: origins.site,
    pages: stackVisitPages,
  });

  backupObjects = api.vaultApiVersion === 1 ? api.createBackupObjects?.(process.env) : undefined;

  return createGatewayApp({
    origins,
    passkeyEntry,
    entryDirectory: process.env.ENTRY_ASSETS_PATH
      ? resolvePath(process.env.ENTRY_ASSETS_PATH)
      : fileURLToPath(new URL('./entries/', import.meta.url)),
    visits,
    ...(backupObjects ? { backupObjects } : {}),
    api,
    site,
    accountApplication: accountAngular,
    authApplication: authAngular,
    vaultApplication: vaultAngular,
    auth,
    observability,
    staticDirectory: process.env.STATIC_ASSETS_PATH
      ? resolvePath(process.env.STATIC_ASSETS_PATH)
      : fileURLToPath(new URL('./static/', import.meta.url)),
    browserTelemetry,
    ...proxyConfiguration(process.env.AUTH_TRUST_PROXY),
  });
}

async function configureRealtime(access: NonNullable<EmbeddedAuthentication['realtime']>): Promise<void> {
  const module = await loadRealtime(new URL('../realtime/app.js', import.meta.url));

  if (stopping) {
    return;
  }

  realtime = module.attachRealtimeServer(server, access);

  await subscribeRealtime(realtimeTransport, realtime);
}

async function bootstrap() {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('gateway_configuration_invalid');
  }

  const origins = webOrigins(process.env, port);

  const entry = resolveEntry(process.env.API_APP_PATH, '../api/app.js');
  const siteEntry = resolveEntry(process.env.SITE_APP_PATH, '../site/server/entry.mjs');
  const accountEntry = resolveEntry(process.env.APPLICATION_APP_PATH, '../app/server/server.mjs');
  const authEntry = resolveEntry(process.env.AUTH_APP_PATH, '../auth/server/server.mjs');
  const vaultEntry = resolveEntry(process.env.VAULT_APP_PATH, '../vault/server/server.mjs');
  const [api, site, accountAngular, authAngular, vaultAngular] = await Promise.all([
    loadApi(entry),
    loadSite(siteEntry),
    loadApplication(accountEntry),
    loadApplication(authEntry),
    loadApplication(vaultEntry),
  ]);

  if (stopping) {
    return;
  }

  const signupMode = api.singlePasskeySignupMode?.();

  if (process.env.DATABASE_URL) {
    await configureAuthentication(api, process.env.DATABASE_URL, origins);
  }

  if (stopping) {
    return;
  }

  const siteAssets = await (site ? browserAssets(site.clientDirectory) : Promise.resolve(undefined));

  if (stopping) {
    return;
  }

  const application = configureApplication({
    api,
    site,
    accountAngular,
    authAngular,
    vaultAngular,
    origins,
    siteAssets,
    passkeyEntry: signupMode === 'on' || signupMode === 'preview',
  });

  server.on('request', application);

  if (auth?.realtime) {
    await configureRealtime(auth.realtime);
  }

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
}

void bootstrap().catch((error: unknown) => {
  if (error instanceof Error && error.message === 'SINGLE_PASSKEY_SIGNUP must be off, preview, or on') {
    console.error('SINGLE_PASSKEY_SIGNUP must be off, preview, or on');
  }

  if (!stopping) {
    void stop(1);
  }
});

async function signalReadiness(): Promise<void> {
  const { emitReadySignal } = await import('@nx/js/ready-signal');

  emitReadySignal(server);
}
