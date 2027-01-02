import type { runAssistantJob } from '@nive/backend-assistant';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  signals: new Map<string, () => void>(),
  startReminders: vi.fn(),
  stopReminders: vi.fn(),
  query: vi.fn(),
  close: vi.fn(),
  exit: vi.fn(),
  event: vi.fn(),
  shutdown: vi.fn(),
  runJob: vi.fn((_job: unknown, work: () => Promise<void>) => work()),
  sweepJobs: vi.fn(),
  enqueue: vi.fn(),
  runAssistant: vi.fn(),
  closeAssistant: vi.fn<() => Promise<void>>(),
  registerDelivery: vi.fn<(deliver: (id: string) => Promise<void>) => void>(),
  runAssistantJob: vi.fn<typeof runAssistantJob>(),
  redis: vi.fn(),
  cleanDocuments: vi.fn(),
  objects: {},
  db: {},
}));

const payments = {
  subject: 'https://example.test',
  publicKey: 'synthetic-public',
  privateKey: 'synthetic-private',
};

vi.mock('@nive/backend-assistant', () => ({
  AssistantJobStore: class {
    sweep = boundary.sweepJobs;
  },
  assistantJobsEnabled: (env: NodeJS.ProcessEnv) => env['ASSISTANT_JOBS'] === 'on',
  createAssistantConsumer: (_connection: unknown, _concurrency: number, deliver: (id: string) => Promise<void>) => {
    boundary.registerDelivery(deliver);

    return {
      waitUntilReady: vi.fn().mockResolvedValue(undefined),
      run: boundary.runAssistant,
      close: boundary.closeAssistant,
    };
  },
  createAssistantQueue: () => ({ enqueue: boundary.enqueue, close: vi.fn().mockResolvedValue(undefined) }),
  runAssistantJob: boundary.runAssistantJob,
}));
vi.mock('@nive/backend-assistant/documents', () => ({
  cleanDocumentStorage: boundary.cleanDocuments,
  documentStorageEnabled: (env: NodeJS.ProcessEnv) => env['DOCUMENT_STORAGE'] === 'on',
}));
vi.mock('@visomi-stack/backend-shared', () => ({ createPrivateObjects: () => boundary.objects }));
vi.mock('@nive/backend-notifications', () => ({ startPaymentReminderSender: boundary.startReminders }));
vi.mock('@visomi-stack/backend-db', () => ({
  createDatabase: () => ({ db: boundary.db, pool: { query: boundary.query }, close: boundary.close }),
}));
vi.mock('@visomi-stack/web-backend-shared', () => ({
  initializeObservability: () => ({
    event: boundary.event,
    shutdown: boundary.shutdown,
    runJob: boundary.runJob,
  }),
}));
vi.mock('ioredis', () => ({ Redis: boundary.redis }));
vi.mock('./config', () => ({
  workerConfig: () => ({
    databaseUrl: 'synthetic',
    assistant: process.env.ASSISTANT_JOBS === 'on' ? { redisUrl: 'redis://127.0.0.1:6379', concurrency: 1 } : undefined,
    payments: process.env.WEB_PUSH_PUBLIC_KEY ? payments : undefined,
    documents: process.env.DOCUMENT_STORAGE === 'on',
  }),
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubEnv('ASSISTANT_JOBS', '');
  vi.stubEnv('WEB_PUSH_PUBLIC_KEY', payments.publicKey);
  vi.stubEnv('DOCUMENT_STORAGE', '');
  boundary.signals.clear();
  boundary.query.mockReset().mockResolvedValue(undefined);
  boundary.close.mockResolvedValue(undefined);
  boundary.closeAssistant.mockReset().mockResolvedValue(undefined);
  boundary.runAssistantJob.mockReset().mockResolvedValue('ready');
  boundary.shutdown.mockResolvedValue(true);
  boundary.stopReminders.mockReset().mockResolvedValue(undefined);
  boundary.startReminders.mockReturnValue(boundary.stopReminders);
  const once = process.once.bind(process);

  vi.spyOn(process, 'once').mockImplementation((name, listener) => {
    if (name === 'SIGTERM' || name === 'SIGINT') {
      boundary.signals.set(name, listener as () => void);

      return process;
    }

    return once(name, listener);
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => boundary.exit(code) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function start() {
  const { startWorker } = await import('./main');

  void startWorker();

  await vi.advanceTimersByTimeAsync(0);
}

function pending() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });

  return { promise, resolve };
}

function mockRedisConnection() {
  return {
    on: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    config: vi.fn().mockResolvedValue(['maxmemory-policy', 'noeviction']),
    disconnect: vi.fn(),
  };
}

it('starts payment delivery without Redis and drains it before closing the database', async () => {
  const draining = pending();

  boundary.stopReminders.mockReturnValueOnce(draining.promise);

  await start();

  expect(boundary.query).toHaveBeenCalledExactlyOnceWith('SELECT 1');
  expect(boundary.startReminders).toHaveBeenCalledExactlyOnceWith(
    boundary.db,
    payments,
    expect.any(Function),
    expect.any(Function),
  );
  expect(boundary.redis).not.toHaveBeenCalled();

  const observe = boundary.startReminders.mock.calls[0][3] as (work: () => Promise<void>) => Promise<void>;
  const deliver = vi.fn().mockResolvedValue(undefined);

  await observe(deliver);

  expect(boundary.runJob).toHaveBeenCalledExactlyOnceWith(undefined, deliver, { logCorrelation: false });
  expect(deliver).toHaveBeenCalledOnce();
  expect(boundary.signals.get('SIGTERM')).toBeTypeOf('function');

  boundary.signals.get('SIGTERM')?.();

  expect(boundary.stopReminders).toHaveBeenCalledOnce();
  expect(boundary.close).not.toHaveBeenCalled();

  draining.resolve();

  await vi.advanceTimersByTimeAsync(0);

  expect(boundary.close).toHaveBeenCalledOnce();
  expect(boundary.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('does not start payment delivery after a stop during database readiness', async () => {
  const ready = pending();

  boundary.query.mockReturnValueOnce(ready.promise);

  await start();

  expect(boundary.query).toHaveBeenCalledOnce();
  expect(boundary.startReminders).not.toHaveBeenCalled();
  expect(boundary.signals.get('SIGTERM')).toBeTypeOf('function');

  boundary.signals.get('SIGTERM')?.();
  ready.resolve();

  await vi.advanceTimersByTimeAsync(0);

  expect(boundary.startReminders).not.toHaveBeenCalled();
  expect(boundary.stopReminders).not.toHaveBeenCalled();
  expect(boundary.close).toHaveBeenCalledOnce();
  expect(boundary.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('runs document cleanup without Web Push keys or the assistant consumer', async () => {
  vi.stubEnv('WEB_PUSH_PUBLIC_KEY', undefined);
  vi.stubEnv('DOCUMENT_STORAGE', 'on');
  boundary.cleanDocuments.mockResolvedValue('none');

  await start();

  expect(boundary.cleanDocuments).toHaveBeenCalledExactlyOnceWith(boundary.db, boundary.objects);
  expect(boundary.startReminders).not.toHaveBeenCalled();
  expect(boundary.redis).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(2_000);

  expect(boundary.cleanDocuments).toHaveBeenCalledTimes(2);

  boundary.signals.get('SIGTERM')?.();

  await vi.advanceTimersByTimeAsync(0);

  expect(boundary.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('starts reminders and keeps sweeping assistant jobs while document cleanup is stalled', async () => {
  vi.stubEnv('ASSISTANT_JOBS', 'on');
  vi.stubEnv('DOCUMENT_STORAGE', 'on');
  boundary.redis.mockImplementation(mockRedisConnection);
  const firstSweep = pending();

  boundary.cleanDocuments.mockReturnValueOnce(pending().promise);
  boundary.sweepJobs.mockResolvedValue([]).mockImplementationOnce(async () => {
    await firstSweep.promise;

    return [];
  });

  await start();

  await vi.dynamicImportSettled();

  expect(boundary.cleanDocuments).toHaveBeenCalledOnce();
  expect(boundary.sweepJobs).toHaveBeenCalledOnce();
  expect(boundary.startReminders).not.toHaveBeenCalled();

  firstSweep.resolve();

  await vi.advanceTimersByTimeAsync(6_000);

  expect(boundary.startReminders).toHaveBeenCalledOnce();
  expect(boundary.runAssistant).toHaveBeenCalledOnce();
  expect(boundary.event).toHaveBeenCalledWith('runtime.started');
  expect(boundary.sweepJobs).toHaveBeenCalledTimes(4);
  expect(boundary.enqueue).toHaveBeenCalledTimes(4);
  expect(boundary.cleanDocuments).toHaveBeenCalledOnce();
  expect(boundary.exit).not.toHaveBeenCalled();

  boundary.signals.get('SIGTERM')?.();

  await vi.advanceTimersByTimeAsync(14_999);

  expect(boundary.stopReminders).toHaveBeenCalledOnce();
  expect(boundary.sweepJobs).toHaveBeenCalledTimes(4);
  expect(boundary.cleanDocuments).toHaveBeenCalledOnce();
  expect(boundary.close).not.toHaveBeenCalled();
  expect(boundary.exit).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);

  expect(boundary.event).toHaveBeenCalledWith('runtime.failed', 'shutdown_failed');
  expect(boundary.exit).toHaveBeenCalledExactlyOnceWith(1);
});

it('stops admitting claims at SIGTERM and reserves the last three seconds for cleanup', async () => {
  vi.stubEnv('ASSISTANT_JOBS', 'on');
  boundary.redis.mockImplementation(mockRedisConnection);
  boundary.sweepJobs.mockResolvedValue([]);
  const drain = pending();

  boundary.closeAssistant.mockReturnValueOnce(drain.promise);

  await start();

  const [deliver] = boundary.registerDelivery.mock.calls[0];

  await deliver('synthetic-active-wake-up');

  const signal = boundary.runAssistantJob.mock.calls[0][3]?.shutdown;

  boundary.signals.get('SIGTERM')?.();

  await deliver('synthetic-late-wake-up');

  await vi.advanceTimersByTimeAsync(11_999);

  expect(boundary.closeAssistant).toHaveBeenCalledOnce();
  expect(boundary.runAssistantJob).toHaveBeenCalledOnce();
  expect(signal?.aborted).toBe(false);
  expect(boundary.close).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);

  expect(signal?.aborted).toBe(true);

  drain.resolve();

  await vi.advanceTimersByTimeAsync(0);

  expect(boundary.close).toHaveBeenCalledOnce();
  expect(boundary.shutdown).toHaveBeenCalledExactlyOnceWith(1_000);
  expect(boundary.exit).toHaveBeenCalledExactlyOnceWith(0);
});
