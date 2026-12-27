import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { LOCALE_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { Session } from '../session/session';

import { AuthHttp } from './http';

it('aborts a superseded verification before its response can change the session', async () => {
  const accept = vi.fn();
  const cancellation = new AbortController();

  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      AuthHttp,
      { provide: LOCALE_ID, useValue: 'es-MX' },
      {
        provide: Session,
        useValue: {
          accept,
          cancellation: () => cancellation.signal,
          operationVersion: () => 0,
          token: async () => 'synthetic-csrf',
        },
      },
    ],
  });
  const api = TestBed.inject(AuthHttp);
  const http = TestBed.inject(HttpTestingController);
  const controller = new AbortController();
  const operation = api.request('POST', '/passkeys/combined/authentication/verify', {}, controller.signal);
  const failure = expect(operation).rejects.toMatchObject({ name: 'AbortError' });

  await Promise.resolve();

  const request = http.expectOne('/api/auth/passkeys/combined/authentication/verify');

  expect(request.request.headers.get('x-auth-locale')).toBe('es');

  controller.abort();

  await failure;

  expect(request.cancelled).toBe(true);
  expect(accept).not.toHaveBeenCalled();
  http.verify();
});

it('cancels an in-flight security change when logout begins', async () => {
  const accept = vi.fn();
  const cancellation = new AbortController();

  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      AuthHttp,
      { provide: LOCALE_ID, useValue: 'en-US' },
      {
        provide: Session,
        useValue: {
          accept,
          cancellation: () => cancellation.signal,
          operationVersion: () => 0,
          token: async () => 'synthetic-csrf',
        },
      },
    ],
  });
  const api = TestBed.inject(AuthHttp);
  const http = TestBed.inject(HttpTestingController);
  const operation = api.request('POST', '/password/change', { password: 'synthetic private password' });
  const failure = expect(operation).rejects.toMatchObject({ name: 'AbortError' });

  await Promise.resolve();

  const request = http.expectOne('/api/auth/password/change');

  expect(request.request.headers.get('x-auth-locale')).toBe('en');

  cancellation.abort();
  expect(request.cancelled).toBe(true);

  await failure;

  expect(accept).not.toHaveBeenCalled();
  http.verify();
});
