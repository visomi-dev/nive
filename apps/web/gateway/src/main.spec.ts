/* eslint-disable max-lines -- One boundary fixture verifies the complete gateway executable lifecycle. */
import type * as BackendWeb from '@visomi-stack/web-backend-shared';
import type * as Backend from '@visomi-stack/backend-shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  signals: new Map<string, () => void>(),
  events: new Map<string, () => void>(),
  server: {
    once: vi.fn(),
    on: vi.fn(),
    prependListener: vi.fn(),
    listen: vi.fn(),
    close: vi.fn(),
    closeAllConnections: vi.fn(),
  },
  observability: { event: vi.fn(), shutdown: vi.fn() },
  database: { db: {}, pool: { query: vi.fn() }, close: vi.fn() },
  api: { authConfig: vi.fn(), createAuthentication: vi.fn(), createApp: vi.fn() },
  auth: { middleware: [] },
  initialize: vi.fn(),
  createDatabase: vi.fn(),
  smtpConfig: vi.fn(),
  createSmtp: vi.fn(),
  smtp: { send: vi.fn(), close: vi.fn() },
  createServer: vi.fn(),
  createGatewayApp: vi.fn(),
  loadApi: vi.fn(),
  loadSite: vi.fn(),
  loadApplication: vi.fn(),
  loadRealtime: vi.fn(),
  attachRealtime: vi.fn(),
  closeRealtime: vi.fn(),
  notifyDeviceApproval: vi.fn(),
  notifySession: vi.fn(),
  notifyUser: vi.fn(),
  redisTransport: vi.fn(),
  application: { createApp: vi.fn(), clientDirectory: '/synthetic/app/browser' },
  browserAssets: vi.fn(),
  browserTelemetry: vi.fn(),
  closeBrowserTelemetry: vi.fn(),
  site: { handler: vi.fn(), clientDirectory: '/synthetic/site/client' },
  ready: vi.fn(),
}));

vi.mock('node:http', () => ({ createServer: boundary.createServer }));
vi.mock('@visomi-stack/web-backend-shared', async (original) => {
  const { httpConnectionDrainer, proxyConfiguration } = await original<typeof BackendWeb>();

  return {
    httpConnectionDrainer,
    proxyConfiguration,
    initializeObservability: boundary.initialize,
    browserAssets: boundary.browserAssets,
    createBrowserTelemetry: boundary.browserTelemetry,
    createVisitAnalytics: () => ({ router: vi.fn(), summary: vi.fn(), close: vi.fn() }),
  };
});
vi.mock('@visomi-stack/backend-db', () => ({ createDatabase: boundary.createDatabase }));
vi.mock('@visomi-stack/backend-shared', async (original) => {
  const shared = await original<typeof Backend>();

  return {
    ...shared,
    createRedisRealtimeTransport: boundary.redisTransport,
    smtpConfig: boundary.smtpConfig,
    createSmtp: boundary.createSmtp,
  };
});
vi.mock('./api-module', () => ({ loadApi: boundary.loadApi }));
vi.mock('./site-module', () => ({ loadSite: boundary.loadSite }));
vi.mock('./application-module', () => ({ loadApplication: boundary.loadApplication }));
vi.mock('./realtime-module', () => ({ loadRealtime: boundary.loadRealtime }));
vi.mock('./app', () => ({ createGatewayApp: boundary.createGatewayApp }));
vi.mock('@nx/js/ready-signal', () => ({ emitReadySignal: boundary.ready }));

const originalExitCode = process.exitCode;

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubEnv('DATABASE_URL', '');
  vi.stubEnv('REALTIME_REDIS_URL', '');
  vi.stubEnv('API_APP_PATH', '/synthetic/compiled/api/app.js');
  vi.stubEnv('SITE_APP_PATH', '/synthetic/compiled/site/server/entry.mjs');
  vi.stubEnv('APPLICATION_APP_PATH', '/synthetic/compiled/app/server/server.mjs');
  vi.stubEnv('AUTH_APP_PATH', '/synthetic/compiled/auth/server/server.mjs');
  vi.stubEnv('AUTH_TRUST_PROXY', '');
  vi.stubEnv('HOST', '127.0.0.1');
  vi.stubEnv('PORT', '3456');
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('NX_READY_SIGNAL_SOCKET', '');
  vi.stubEnv('AUTH_ORIGIN', undefined);
  vi.stubEnv('SITE_ORIGIN', undefined);
  vi.stubEnv('VAULT_ORIGIN', undefined);
  vi.stubEnv('SINGLE_PASSKEY_SIGNUP', undefined);
  boundary.browserAssets.mockResolvedValue(new Map());
  boundary.browserTelemetry.mockReturnValue({
    context: 'synthetic-context',
    router: 'synthetic-router',
    close: boundary.closeBrowserTelemetry,
  });
  boundary.signals.clear();
  boundary.events.clear();
  boundary.initialize.mockReturnValue(boundary.observability);
  boundary.createDatabase.mockReturnValue(boundary.database);
  boundary.smtpConfig.mockReturnValue(undefined);
  boundary.createSmtp.mockReturnValue(boundary.smtp);
  boundary.smtp.close.mockImplementation(() => undefined);
  boundary.database.pool.query.mockResolvedValue({ rows: [] });
  boundary.database.close.mockResolvedValue(undefined);
  boundary.observability.shutdown.mockResolvedValue(true);
  boundary.api.authConfig.mockReturnValue({});
  boundary.api.createAuthentication.mockReturnValue(boundary.auth);
  boundary.loadApi.mockResolvedValue(boundary.api);
  boundary.loadSite.mockResolvedValue(boundary.site);
  boundary.loadApplication.mockResolvedValue(boundary.application);
  boundary.loadRealtime.mockResolvedValue({ attachRealtimeServer: boundary.attachRealtime });
  boundary.attachRealtime.mockReturnValue({
    close: boundary.closeRealtime,
    notifyDeviceApproval: boundary.notifyDeviceApproval,
    notifySession: boundary.notifySession,
    notifyUser: boundary.notifyUser,
  });
  boundary.closeRealtime.mockResolvedValue(undefined);
  boundary.createGatewayApp.mockReturnValue('synthetic-app');
  boundary.createServer.mockReturnValue(boundary.server);
  boundary.server.once.mockImplementation((name, callback) => boundary.events.set(name, callback));
  boundary.server.close.mockImplementation((callback) => callback());
  const on = process.on.bind(process);

  vi.spyOn(process, 'on').mockImplementation((name, callback) => {
    if (name !== 'SIGINT' && name !== 'SIGTERM') {
      return on(name, callback);
    }

    boundary.signals.set(name, callback as () => void);

    return process;
  });
  vi.spyOn(process, 'off').mockReturnValue(process);
});

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function start() {
  await import('./main');

  await vi.advanceTimersByTimeAsync(0);
}

describe('gateway executable ownership', () => {
  it('starts and closes the compiled Vault backup transport', async () => {
    const backupObjects = { close: vi.fn() };
    const api = { ...boundary.api, vaultApiVersion: 1, createBackupObjects: () => backupObjects };

    boundary.loadApi.mockResolvedValueOnce(api);

    await start();

    expect(boundary.createGatewayApp.mock.calls[0][0]).toMatchObject({ backupObjects });
    boundary.signals.get('SIGTERM')!();

    await vi.advanceTimersByTimeAsync(0);

    expect(backupObjects.close).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'https://synthetic.example.test'])(
    'owns visit intake independently of technical telemetry for %s',
    async (origin) => {
      vi.stubEnv('SITE_ORIGIN', origin);

      await start();

      expect(boundary.createGatewayApp).toHaveBeenCalledWith(
        expect.objectContaining({
          visits: expect.objectContaining({
            router: expect.any(Function),
            summary: expect.any(Function),
            close: expect.any(Function),
          }),
        }),
      );

      boundary.signals.get('SIGTERM')!();

      await vi.advanceTimersByTimeAsync(0);

      expect(process.exitCode).toBe(0);
    },
  );

  it('passes the explicit single-hop ingress policy to the application', async () => {
    vi.stubEnv('AUTH_TRUST_PROXY', '1-hop');

    await start();

    expect(boundary.createGatewayApp).toHaveBeenCalledWith(expect.objectContaining({ trustProxy: 1 }));
  });

  it('resolves the explicit public asset directory used by source-based development', async () => {
    vi.stubEnv('STATIC_ASSETS_PATH', '/synthetic/compiled/gateway/static');
    vi.stubEnv('ENTRY_ASSETS_PATH', '/synthetic/compiled/gateway/entries');

    await start();

    expect(boundary.createGatewayApp).toHaveBeenCalledWith(
      expect.objectContaining({
        staticDirectory: '/synthetic/compiled/gateway/static',
        entryDirectory: '/synthetic/compiled/gateway/entries',
      }),
    );
  });

  const approvals = { origin: 'https://app.example.test' };

  it('uses the configured Redis transport and closes it with the host', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');
    vi.stubEnv('REALTIME_REDIS_URL', 'redis://synthetic');
    boundary.api.createAuthentication.mockReturnValue({ ...boundary.auth, realtime: approvals });
    const transport = { publish: vi.fn(), subscribe: vi.fn(), close: vi.fn() };

    boundary.redisTransport.mockReturnValue(transport);

    await start();

    expect(transport.subscribe).toHaveBeenCalledOnce();
    const reportFailure = boundary.redisTransport.mock.calls[0][1];

    reportFailure();
    expect(boundary.observability.event).toHaveBeenCalledWith('runtime.failed');
    boundary.signals.get('SIGTERM')!();

    await vi.advanceTimersByTimeAsync(0);

    expect(transport.close).toHaveBeenCalledOnce();
  });

  it('does not listen if shutdown begins while subscribing to events', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');
    vi.stubEnv('REALTIME_REDIS_URL', 'redis://synthetic');
    boundary.api.createAuthentication.mockReturnValue({ ...boundary.auth, realtime: approvals });
    let subscribed!: () => void;
    const subscription = new Promise<void>((resolve) => {
      subscribed = resolve;
    });

    boundary.redisTransport.mockReturnValue({ subscribe: () => subscription, close: vi.fn() });

    await start();

    boundary.signals.get('SIGTERM')!();
    subscribed();

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.server.listen).not.toHaveBeenCalled();
  });

  it.each([false, true])('provides a transport-neutral publisher when realtime is enabled=%s', async (enabled) => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');
    boundary.api.createAuthentication.mockReturnValue({ ...boundary.auth, realtime: enabled ? approvals : undefined });

    await start();

    const { realtimePublisher } = boundary.api.createAuthentication.mock.calls[0][0];

    await realtimePublisher.notifyDeviceApproval('synthetic-request');

    await realtimePublisher.notifySession('synthetic-session');

    await realtimePublisher.notifyUser('synthetic-user');

    expect(boundary.notifyDeviceApproval.mock.calls).toEqual(enabled ? [['synthetic-request']] : []);
    expect(boundary.notifySession.mock.calls).toEqual(enabled ? [['synthetic-session']] : []);
    expect(boundary.notifyUser.mock.calls).toEqual(enabled ? [['synthetic-user']] : []);
  });

  it.each([false, true])('closes upgraded connections before the database when close fails=%s', async (fails) => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');
    boundary.api.createAuthentication.mockReturnValue({ ...boundary.auth, realtime: approvals });

    if (fails) {
      boundary.closeRealtime.mockRejectedValue(new Error('SYNTHETIC_CLOSE_FAILURE'));
    }

    await start();

    expect(boundary.loadRealtime.mock.calls[0][0].pathname).toMatch(/\/realtime\/app.js$/);
    expect(boundary.attachRealtime).toHaveBeenCalledWith(boundary.server, approvals);
    expect(boundary.attachRealtime.mock.invocationCallOrder[0]).toBeLessThan(
      boundary.server.listen.mock.invocationCallOrder[0],
    );
    boundary.signals.get('SIGTERM')!();

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.closeRealtime.mock.invocationCallOrder[0]).toBeLessThan(
      boundary.database.close.mock.invocationCallOrder[0],
    );
    expect(boundary.server.close).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(fails ? 1 : 0);
  });

  it('does not attach realtime if shutdown begins while loading the factory', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');
    boundary.api.createAuthentication.mockReturnValue({ ...boundary.auth, realtime: approvals });
    let loaded!: (module: { attachRealtimeServer: typeof boundary.attachRealtime }) => void;

    boundary.loadRealtime.mockReturnValue(new Promise((resolve) => (loaded = resolve)));

    await start();

    boundary.signals.get('SIGTERM')!();
    loaded({ attachRealtimeServer: boundary.attachRealtime });

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.attachRealtime).not.toHaveBeenCalled();
    expect(boundary.server.listen).not.toHaveBeenCalled();
  });

  it.each([undefined, 'https://frontend.example.test'])(
    'mounts browser telemetry by default using origin %s',
    async (origin) => {
      vi.stubEnv('SITE_ORIGIN', origin);

      await start();

      expect(boundary.browserAssets).toHaveBeenCalledWith(boundary.site.clientDirectory);
      expect(boundary.browserTelemetry).toHaveBeenCalledWith({
        observability: boundary.observability,
        assets: { 'web-site': new Map() },
        origin: origin ?? 'http://www.nive.localhost:3456',
      });
      expect(boundary.createGatewayApp).toHaveBeenCalledWith(
        expect.objectContaining({
          browserTelemetry: {
            context: 'synthetic-context',
            router: 'synthetic-router',
            close: boundary.closeBrowserTelemetry,
          },
        }),
      );
      boundary.signals.get('SIGTERM')!();

      await vi.advanceTimersByTimeAsync(0);

      expect(boundary.closeBrowserTelemetry).toHaveBeenCalledOnce();
    },
  );

  it('registers no browser assets when the website is unavailable', async () => {
    boundary.loadSite.mockResolvedValue(undefined);

    await start();

    expect(boundary.browserTelemetry).toHaveBeenCalledWith(expect.objectContaining({ assets: {} }));
  });
  it('does not create intake resources after shutdown while the asset allowlist is loading', async () => {
    let loaded!: (assets: Map<string, unknown>) => void;

    boundary.browserAssets.mockReturnValue(new Promise((resolve) => (loaded = resolve)));

    await start();

    boundary.signals.get('SIGTERM')!();
    loaded(new Map());

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.browserTelemetry).not.toHaveBeenCalled();
    expect(boundary.server.listen).not.toHaveBeenCalled();
  });
  it('uses default networking and the adjacent compiled API when no overrides are configured', async () => {
    vi.stubEnv('HOST', undefined);
    vi.stubEnv('PORT', undefined);
    vi.stubEnv('API_APP_PATH', '');
    vi.stubEnv('SITE_APP_PATH', '');
    vi.stubEnv('APPLICATION_APP_PATH', '');
    vi.stubEnv('AUTH_APP_PATH', '');

    await start();

    expect(boundary.server.listen).toHaveBeenCalledWith(3000, 'localhost', expect.any(Function));
    expect(boundary.loadApi.mock.calls[0][0].pathname).toMatch(/\/api\/app.js$/);
    expect(boundary.loadSite.mock.calls[0][0].pathname).toMatch(/\/site\/server\/entry.mjs$/);
    expect(boundary.loadApplication.mock.calls[0][0].pathname).toMatch(/\/app\/server\/server.mjs$/);
    expect(boundary.loadApplication.mock.calls[1][0].pathname).toMatch(/\/auth\/server\/server.mjs$/);
    expect(boundary.loadApplication.mock.calls[2][0].pathname).toMatch(/\/vault\/server\/server.mjs$/);
  });

  it.each([false, true])('does not fail startup if optional Nx readiness fails: %s', async (fails) => {
    vi.stubEnv('NX_READY_SIGNAL_SOCKET', '/synthetic/ready.sock');

    if (fails) {
      boundary.ready.mockImplementation(() => {
        throw new Error('SYNTHETIC_OPTIONAL_READY');
      });
    }

    await start();

    boundary.server.listen.mock.calls[0][2]();

    await vi.dynamicImportSettled();

    expect(boundary.ready).toHaveBeenCalledWith(boundary.server);
    expect(boundary.observability.event).toHaveBeenCalledExactlyOnceWith('runtime.started');
  });

  it('reports an idle pool failure using only a controlled operational event', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');

    await start();

    boundary.createDatabase.mock.calls[0][1]();
    expect(boundary.observability.event).toHaveBeenCalledExactlyOnceWith('runtime.failed');
  });

  it('handles listener failure and an unsuccessful telemetry flush', async () => {
    await start();

    boundary.observability.shutdown.mockResolvedValue(false);
    boundary.events.get('error')!();

    await vi.advanceTimersByTimeAsync(0);

    expect(process.exitCode).toBe(1);
    expect(boundary.observability.event).toHaveBeenCalledWith('runtime.failed', 'startup_failed');
  });

  it('does not restart shutdown when module loading rejects after a signal', async () => {
    let reject!: (error: Error) => void;

    boundary.loadApi.mockReturnValue(new Promise((_resolve, failed) => (reject = failed)));

    await start();

    boundary.signals.get('SIGTERM')!();
    reject(new Error('SYNTHETIC_LATE_IMPORT_FAILURE'));

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.server.close).toHaveBeenCalledOnce();
    expect(boundary.observability.event).toHaveBeenCalledExactlyOnceWith('runtime.stopped', 'none');
  });
  it('loads the compiled public API and initializes one host runtime', async () => {
    await start();

    expect(boundary.initialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ service: 'web-gateway' }));
    expect(boundary.loadApi.mock.calls[0][0].href).toBe('file:///synthetic/compiled/api/app.js');
    expect(boundary.createGatewayApp).toHaveBeenCalledWith({
      api: boundary.api,
      site: boundary.site,
      accountApplication: boundary.application,
      authApplication: boundary.application,
      vaultApplication: boundary.application,
      passkeyEntry: false,
      auth: undefined,
      observability: boundary.observability,
      browserTelemetry: boundary.browserTelemetry.mock.results[0].value,
      staticDirectory: expect.stringMatching(/gateway\/src\/static\/$/),
      entryDirectory: expect.stringMatching(/gateway\/src\/entries\/$/),
      origins: {
        site: 'http://www.nive.localhost:3456',
        auth: 'http://auth.nive.localhost:3456',
        app: 'http://app.nive.localhost:3456',
        vault: 'http://vault.nive.localhost:3456',
        apex: undefined,
      },

      visits: expect.objectContaining({ router: expect.any(Function) }),
    });
    expect(boundary.server.on).toHaveBeenCalledWith('request', 'synthetic-app');
    expect(boundary.server.listen).toHaveBeenCalledWith(3456, '127.0.0.1', expect.any(Function));
    expect(boundary.createDatabase).not.toHaveBeenCalled();
    boundary.server.listen.mock.calls[0][2]();
    expect(boundary.observability.event).toHaveBeenCalledWith('runtime.started');
  });

  it('creates one pool and passes the API-owned authentication chain to the host', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');
    vi.stubEnv('AUTH_TRUST_PROXY', '127.0.0.1, ::1');

    await start();

    expect(boundary.database.pool.query).toHaveBeenCalledExactlyOnceWith('SELECT 1');
    expect(boundary.api.createAuthentication).toHaveBeenCalledExactlyOnceWith({
      database: boundary.database.db,
      pool: boundary.database.pool,
      config: {},
      realtimePublisher: expect.any(Object),
    });
    expect(boundary.createGatewayApp).toHaveBeenCalledWith(
      expect.objectContaining({ auth: boundary.auth, trustProxy: ['127.0.0.1', '::1'] }),
    );
    boundary.signals.get('SIGTERM')!();

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.database.close).toHaveBeenCalledOnce();
    expect(boundary.database.close.mock.invocationCallOrder[0]).toBeLessThan(
      boundary.observability.shutdown.mock.invocationCallOrder[0],
    );
  });

  it.each(['SIGTERM', 'SIGINT'])('drains and flushes exactly once on repeated %s', async (signal) => {
    boundary.observability.shutdown.mockImplementationOnce(() => {
      expect(process.off).not.toHaveBeenCalledWith(signal, boundary.signals.get(signal));
      boundary.signals.get(signal)!();

      return Promise.resolve(true);
    });

    await start();

    boundary.signals.get(signal)!();

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.server.close).toHaveBeenCalledOnce();
    expect(boundary.observability.shutdown).toHaveBeenCalledExactlyOnceWith(1000);
    expect(process.exitCode).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sanitizes failed module loading without opening a port', async () => {
    boundary.loadApi.mockRejectedValue(new Error('SYNTHETIC_PRIVATE_PATH'));

    await start();

    expect(boundary.server.listen).not.toHaveBeenCalled();
    expect(boundary.observability.event).toHaveBeenCalledExactlyOnceWith('runtime.failed', 'startup_failed');
    expect(process.exitCode).toBe(1);
  });

  it.each([
    ['PORT', 'invalid'],
    ['AUTH_ORIGIN', 'file:///synthetic'],
    ['AUTH_ORIGIN', 'https://frontend.example.test/synthetic'],
  ])('rejects invalid %s configuration before importing the API (%s)', async (key, value) => {
    vi.stubEnv(key, value);

    await start();

    expect(boundary.loadApi).not.toHaveBeenCalled();
    expect(boundary.server.listen).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('closes an owned pool after failed database startup', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');
    boundary.database.pool.query.mockRejectedValue(new Error('SYNTHETIC_PRIVATE_DATABASE'));

    await start();

    expect(boundary.database.close).toHaveBeenCalledOnce();
    expect(boundary.server.listen).not.toHaveBeenCalled();
    expect(boundary.observability.event).toHaveBeenCalledExactlyOnceWith('runtime.failed', 'startup_failed');
    expect(process.exitCode).toBe(1);
  });

  it('flushes telemetry even when database cleanup fails', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');

    await start();

    boundary.database.close.mockRejectedValue(new Error('SYNTHETIC_PRIVATE_DATABASE'));
    boundary.signals.get('SIGTERM')!();

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.observability.shutdown).toHaveBeenCalledOnce();
    expect(boundary.observability.event).toHaveBeenCalledExactlyOnceWith('runtime.failed', 'shutdown_failed');
    expect(process.exitCode).toBe(1);
  });

  it('does not create resources after shutdown interrupts module loading', async () => {
    let resolve: (api: typeof boundary.api) => void = noop;

    boundary.loadApi.mockReturnValue(new Promise((ready) => (resolve = ready)));

    await start();

    boundary.signals.get('SIGTERM')!();

    await vi.advanceTimersByTimeAsync(0);

    resolve(boundary.api);

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.createDatabase).not.toHaveBeenCalled();
    expect(boundary.server.listen).not.toHaveBeenCalled();
  });

  it('does not listen when database connectivity finishes after shutdown', async () => {
    let resolve: () => void = noop;

    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');
    boundary.database.pool.query.mockReturnValue(new Promise<void>((ready) => (resolve = ready)));

    await start();

    boundary.signals.get('SIGTERM')!();

    await vi.advanceTimersByTimeAsync(0);

    resolve();

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.database.close).toHaveBeenCalledOnce();
    expect(boundary.server.listen).not.toHaveBeenCalled();
  });

  it('enforces the drain and shutdown deadlines', async () => {
    boundary.server.close.mockImplementation(() => undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    await start();

    boundary.signals.get('SIGTERM')!();

    await vi.advanceTimersByTimeAsync(3000);

    expect(boundary.server.closeAllConnections).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(2000);

    expect(exit).toHaveBeenCalledWith(1);
    expect(boundary.observability.event).toHaveBeenCalledExactlyOnceWith('runtime.failed', 'shutdown_timeout');
  });
});

it.each([false, true])(
  'closes its owned SMTP transport and still closes PostgreSQL after SMTP failure: %s',
  async (fails) => {
    vi.stubEnv('DATABASE_URL', 'postgresql://synthetic/unused');
    vi.stubEnv('GOOGLE_AUTH_CLIENT_ID', 'synthetic-client');
    vi.stubEnv('AUTH_TOTP_ENCRYPTION_KEY', 'synthetic-key');
    boundary.smtpConfig.mockReturnValue({ host: 'smtp.example.test' });

    if (fails) {
      boundary.smtp.close.mockImplementation(() => {
        throw new Error('synthetic_smtp_close_failure');
      });
    }

    await import('./main');

    await vi.advanceTimersByTimeAsync(0);

    boundary.signals.get('SIGTERM')!();

    await vi.advanceTimersByTimeAsync(0);

    expect(boundary.createSmtp).toHaveBeenCalledOnce();
    expect(boundary.smtp.close).toHaveBeenCalledOnce();
    expect(boundary.database.close).toHaveBeenCalledOnce();
    expect(boundary.observability.event).toHaveBeenCalledWith(
      fails ? 'runtime.failed' : 'runtime.stopped',
      fails ? 'shutdown_failed' : 'none',
    );
  },
);

const noop = () => undefined;

it('rejects the invalid combined sign-up switch before listening', async () => {
  const message = 'SINGLE_PASSKEY_SIGNUP must be off, preview, or on';
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  boundary.loadApi.mockResolvedValueOnce({
    ...boundary.api,
    singlePasskeySignupMode: () => {
      throw new Error(message);
    },
  });

  await start();

  expect(error).toHaveBeenCalledExactlyOnceWith(message);
  expect(boundary.server.listen).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});
