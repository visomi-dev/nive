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
  redis: vi.fn(),
  loadFakeAgent: vi.fn(),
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
  AssistantJobStore: vi.fn(),
  createAssistantConsumer: vi.fn(),
  createAssistantQueue: vi.fn(),
  runAssistantJob: vi.fn(),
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
vi.mock('./fake-agent', () => {
  boundary.loadFakeAgent();

  return { fakeAgentJob: vi.fn() };
});
vi.mock('./config', () => ({
  workerConfig: () => ({
    databaseUrl: 'synthetic',
    payments: process.env.PAYMENT_REMINDERS === 'on' ? payments : undefined,
    documents: process.env.DOCUMENT_STORAGE === 'on',
  }),
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubEnv('ASSISTANT_JOBS', '');
  vi.stubEnv('PAYMENT_REMINDERS', 'on');
  vi.stubEnv('DOCUMENT_STORAGE', '');
  boundary.signals.clear();
  boundary.query.mockReset().mockResolvedValue(undefined);
  boundary.close.mockResolvedValue(undefined);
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
  await import('./main');

  await vi.advanceTimersByTimeAsync(0);
}

function pending() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });

  return { promise, resolve };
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
  expect(boundary.loadFakeAgent).not.toHaveBeenCalled();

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

it('runs document cleanup with both reminder delivery and the assistant consumer off', async () => {
  vi.stubEnv('PAYMENT_REMINDERS', '');
  vi.stubEnv('DOCUMENT_STORAGE', 'on');
  boundary.cleanDocuments.mockResolvedValue('none');

  await start();

  expect(boundary.cleanDocuments).toHaveBeenCalledExactlyOnceWith(boundary.db, boundary.objects);
  expect(boundary.startReminders).not.toHaveBeenCalled();
  expect(boundary.redis).not.toHaveBeenCalled();
  expect(boundary.loadFakeAgent).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(2_000);

  expect(boundary.cleanDocuments).toHaveBeenCalledTimes(2);

  boundary.signals.get('SIGTERM')?.();

  await vi.advanceTimersByTimeAsync(0);

  expect(boundary.exit).toHaveBeenCalledExactlyOnceWith(0);
});
