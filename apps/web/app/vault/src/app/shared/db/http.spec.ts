import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { VaultError } from '@visomi-stack/shared-db';
import { authInterceptor } from '@nive/web-angular/auth/session/interceptor';
import { Session } from '@nive/web-angular/auth/session/session';

import { DatabaseHttp, vaultRequestFence } from './http';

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

  return { api: TestBed.inject(DatabaseHttp), control: TestBed.inject(HttpTestingController) };
}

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

  const push = api.vault('/synthetic/sync/push', { protocol: 1 });

  await Promise.resolve();

  control.expectOne('/api/vault/synthetic/sync/push').flush({ protocol: 1 });

  await expect(push).resolves.toEqual({ protocol: 1 });

  control.verify();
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
