import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { VaultError } from '@visomi-stack/shared-db';
import { authInterceptor } from '@nive/web-angular/auth/session/interceptor';
import { Session } from '@nive/web-angular/auth/session/session';

import { VaultSyncStatus } from '../vault/vault-sync-status';

import { retryVaultRequest } from './vault-retry';
import { DatabaseHttp, vaultRateLimit, vaultRequestFence } from './http';

it('checks custody after asynchronous CSRF acquisition before a sync request reaches the backend', async () => {
  let releaseToken!: (value: string) => void;
  const token = new Promise<string>((resolve) => {
    releaseToken = resolve;
  });
  const session = new AbortController();

  TestBed.configureTestingModule({
    providers: [
      DatabaseHttp,
      provideHttpClient(withInterceptors([authInterceptor, vaultRequestFence])),
      provideHttpClientTesting(),
      {
        provide: Session,
        useValue: {
          token: () => token,
          full: () => true,
          cancellation: () => session.signal,
          operationVersion: () => 0,
        },
      },
    ],
  });
  const control = TestBed.inject(HttpTestingController);
  const api = TestBed.inject(DatabaseHttp);
  const path = '/synthetic/sync/push';
  let stillCurrent = true;
  const checked = vi.fn();
  const fence = async <T>(start: () => Promise<T>) => {
    checked();

    if (!stillCurrent) {
      throw new VaultError('stale-operation');
    }

    return start();
  };
  const result = api.vault(path, {}, undefined, 'POST', { fence });
  const rejected = expect(result).rejects.toMatchObject({ code: 'stale-operation' });

  expect(checked).not.toHaveBeenCalled();
  stillCurrent = false;
  releaseToken('synthetic-csrf');

  await rejected;

  expect(checked).toHaveBeenCalledOnce();
  control.expectNone(`/api/vault${path}`);
  control.verify();
});

function transport() {
  const session = new AbortController();

  TestBed.configureTestingModule({
    providers: [
      DatabaseHttp,
      provideHttpClient(withInterceptors([authInterceptor, vaultRequestFence])),
      provideHttpClientTesting(),
      {
        provide: Session,
        useValue: {
          token: async () => 'synthetic-csrf',
          full: () => true,
          cancellation: () => session.signal,
          operationVersion: () => 0,
        },
      },
    ],
  });

  return { api: TestBed.inject(DatabaseHttp), control: TestBed.inject(HttpTestingController), session };
}

it('keeps open-vault directory reads alive across destruction of their route provider', async () => {
  const { control } = transport();
  const route = createEnvironmentInjector([DatabaseHttp], TestBed.inject(EnvironmentInjector));
  const api = route.get(DatabaseHttp);
  const lifetime = new AbortController();
  const path = '/api/vault/workspaces?includeDeleting=true';
  const query = new URLSearchParams({ includeDeleting: 'true' });
  const pending = api.readOpenVaultDirectory(query, lifetime.signal);
  const request = control.expectOne(path);

  route.destroy();
  request.flush({ items: [], next: 'next-page' });

  await expect(pending).resolves.toEqual({ items: [], next: 'next-page' });

  query.set('after', 'next-page');
  const next = api.readOpenVaultDirectory(query, lifetime.signal);
  const page = control.expectOne(`${path}&after=next-page`);
  const cancelled = expect(next).rejects.toBeDefined();

  lifetime.abort();
  expect(page.cancelled).toBe(true);

  await cancelled;

  control.verify();
});

it('releases the fence before the server responds and cancels the in-flight request on unsubscribe', async () => {
  const { api, control } = transport();
  const lifetime = new AbortController();
  const entered = vi.fn();
  const released = vi.fn();
  const fence = async <T>(start: () => Promise<T>) => {
    entered();

    try {
      const result = await start();

      return result;
    } finally {
      released();
    }
  };
  const result = api.vault('/synthetic/sync/push', {}, lifetime.signal, 'POST', { fence });
  const cancelled = expect(result).rejects.toMatchObject({ name: 'EmptyError' });

  await vi.waitFor(() => expect(released).toHaveBeenCalledOnce());

  const request = control.expectOne('/api/vault/synthetic/sync/push');

  expect(entered).toHaveBeenCalledOnce();
  expect(request.cancelled).toBe(false);
  lifetime.abort();

  await cancelled;

  expect(request.cancelled).toBe(true);
  control.verify();
});

it('keeps a retirement rate limit out of normal sync and defers another retirement attempt', async () => {
  const { api, control } = transport();
  const path = '/synthetic/devices/revoke';
  const request = api.vault(path, {}, undefined, 'POST', { retirement: true });
  const limited = expect(request).rejects.toMatchObject({ status: 429 });

  await Promise.resolve();

  control.expectOne(`/api/vault${path}`).flush(null, { status: 429, statusText: 'Too Many Requests' });

  await limited;

  await expect(api.vault(path, {}, undefined, 'POST', { retirement: true })).rejects.toMatchObject({ status: 429 });

  const push = api.vault('/synthetic/sync/push', { protocol: 2 });

  await Promise.resolve();

  control.expectOne('/api/vault/synthetic/sync/push').flush({ protocol: 2 });

  await expect(push).resolves.toEqual({ protocol: 2 });

  control.verify();
});

it.each([
  ['activity', 'pull'],
  ['pull', 'activity'],
] as const)('retries %s without pausing %s', async (limited, available) => {
  vi.useFakeTimers();

  try {
    const { api, control, session } = transport();
    const sync = TestBed.inject(VaultSyncStatus);
    const pause = vaultRateLimit(session.signal);
    const operation = new AbortController();
    const path = '/tenants/synthetic/scopes/synthetic/domains/private-resources/sync';
    const endpoint = `${path}/${limited}`;
    const load = retryVaultRequest(
      () => api.vault(endpoint, {}, operation.signal),
      operation.signal,
      limited === 'pull' ? api.waitForLimit : undefined,
    );

    sync.show('syncing');

    await vi.advanceTimersByTimeAsync(0);

    control.expectOne(`/api/vault${endpoint}`).flush(null, {
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'Retry-After': '2' },
    });

    await vi.advanceTimersByTimeAsync(0);

    expect(sync.displayPhase()).toBe(limited === 'pull' ? 'resuming' : 'syncing');
    expect(pause.aborted).toBe(limited === 'pull');

    const waiting = new AbortController();
    const queued = expect(api.vault(endpoint, {}, waiting.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const other = api.vault(`${path}/${available}`, {});

    await vi.advanceTimersByTimeAsync(0);

    control.expectNone(`/api/vault${endpoint}`);
    control.expectOne(`/api/vault${path}/${available}`).flush({ ok: true });

    await expect(other).resolves.toEqual({ ok: true });

    waiting.abort();

    await queued;

    await vi.advanceTimersByTimeAsync(2000);

    control.expectOne(`/api/vault${endpoint}`).flush({ ok: true });

    await expect(load).resolves.toEqual({ ok: true });

    expect(sync.displayPhase()).toBe('syncing');
    control.verify();
  } finally {
    vi.useRealTimers();
  }
});

it('reports a normal sync timeout as a network failure and unsubscribes', async () => {
  vi.useFakeTimers();

  try {
    const { api, control } = transport();
    const path = '/synthetic/sync/push';
    const result = api.vault(path, {}, undefined, 'POST', { timeoutMs: 50, fence: (start) => start() });
    const timedOut = expect(result).rejects.toMatchObject({ status: 0 });

    await vi.advanceTimersByTimeAsync(0);

    const request = control.expectOne(`/api/vault${path}`);

    await vi.advanceTimersByTimeAsync(50);

    await timedOut;

    expect(request.cancelled).toBe(true);
    control.verify();
  } finally {
    vi.useRealTimers();
  }
});

it('ends an unlock at the first 429 and also fails fast during its remaining wait', async () => {
  const { api, control } = transport();
  const path = '/synthetic/devices';
  const request = api.vault(path, undefined, undefined, 'GET', { pauseUnlock: true });
  const paused = expect(request).rejects.toMatchObject({ name: 'VaultUnlockPaused' });

  control.expectOne(`/api/vault${path}`).flush(null, {
    status: 429,
    statusText: 'Too Many Requests',
    headers: { 'Retry-After': '60' },
  });

  await paused;

  await expect(api.vault(path, undefined, undefined, 'GET', { pauseUnlock: true })).rejects.toMatchObject({
    name: 'VaultUnlockPaused',
  });

  control.expectNone(`/api/vault${path}`);
});

it.each(['complete', 'abort'])('clears the sync wait and only retries when the operation can %s', async (outcome) => {
  vi.useFakeTimers();

  try {
    const { api, control } = transport();
    const sync = TestBed.inject(VaultSyncStatus);
    const operation = new AbortController();
    const path = '/synthetic/devices';
    const request = retryVaultRequest(
      () => api.vault(path, undefined, operation.signal),
      operation.signal,
      api.waitForLimit,
    );
    const result =
      outcome === 'abort'
        ? expect(request).rejects.toMatchObject({ name: 'AbortError' })
        : expect(request).resolves.toEqual({ ok: true });

    sync.show('syncing');
    control.expectOne(`/api/vault${path}`).flush(null, { status: 429, statusText: 'Too Many Requests' });

    await vi.advanceTimersByTimeAsync(0);

    expect(sync.displayPhase()).toBe('resuming');
    control.expectNone(`/api/vault${path}`);

    if (outcome === 'abort') {
      operation.abort();
    }

    await vi.advanceTimersByTimeAsync(60_000);

    if (outcome === 'complete') {
      control.expectOne(`/api/vault${path}`).flush({ ok: true });
    } else {
      control.expectNone(`/api/vault${path}`);
    }

    await result;

    expect(sync.displayPhase()).toBe('syncing');
    control.verify();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['resume', 'cancel'] as const)('can %s a pairing write rejected before execution', async (action) => {
  vi.useFakeTimers();

  try {
    const { api, control, session } = transport();
    const sync = TestBed.inject(VaultSyncStatus);
    const cooldown = vaultRateLimit(session.signal);
    const operation = new AbortController();
    const path = '/synthetic/devices/pairing/code';
    const body = { step: 'r1' };
    const request = api.vault(path, body, operation.signal, 'POST', { waitIfLimited: true });
    const result =
      action === 'resume'
        ? expect(request).resolves.toEqual({ ok: true })
        : expect(request).rejects.toMatchObject({ name: 'AbortError' });

    await vi.advanceTimersByTimeAsync(0);

    control.expectOne(`/api/vault${path}`).flush(
      { error: 'rate_limited' },
      {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'Retry-After': '60' },
      },
    );

    await vi.advanceTimersByTimeAsync(0);

    expect(sync.displayPhase()).toBe('continuing');
    expect(cooldown.aborted).toBe(true);
    control.expectNone(`/api/vault${path}`);

    if (action === 'cancel') {
      operation.abort();
    }

    await vi.advanceTimersByTimeAsync(60_000);

    if (action === 'resume') {
      const next = control.expectOne(`/api/vault${path}`);

      expect(next.request.body).toEqual(body);
      next.flush({ ok: true });
    } else {
      control.expectNone(`/api/vault${path}`);
    }

    await result;

    expect(sync.waitingForLimit()).toBe(false);
    control.verify();
  } finally {
    vi.useRealTimers();
  }
});

it('returns a guarded removal rejection to the reviewed operation without scheduling a transport replay', async () => {
  vi.useFakeTimers();

  try {
    const { api, control } = transport();
    const path = '/synthetic/devices/revoke';
    const rejected = expect(api.vault(path, {})).rejects.toMatchObject({ status: 429 });

    await vi.advanceTimersByTimeAsync(0);

    control
      .expectOne(`/api/vault${path}`)
      .flush(
        { error: 'rate_limited' },
        { status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '60' } },
      );

    await rejected;

    await vi.advanceTimersByTimeAsync(60_000);

    control.expectNone(`/api/vault${path}`);
    control.verify();
  } finally {
    vi.useRealTimers();
  }
});

it('does not replay a pairing write for an operation-specific 429', async () => {
  const { api, control } = transport();
  const path = '/synthetic/devices/pairing/code';
  const request = api.vault(path, { step: 'r1' }, undefined, 'POST', { waitIfLimited: true });
  const rejected = expect(request).rejects.toMatchObject({ status: 429 });

  await Promise.resolve();

  control.expectOne(`/api/vault${path}`).flush(
    { error: 'rate_limited' },
    {
      status: 429,
      statusText: 'Too Many Requests',
    },
  );

  await rejected;

  control.verify();
});
