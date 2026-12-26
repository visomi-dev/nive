import { TestBed } from '@angular/core/testing';
import * as webauthn from '@simplewebauthn/browser';

import { Session } from '../session/session';
import { AuthHttp } from '../shared/http';

import { Passkeys } from './passkeys';

// Another page may have loaded the adapter in this shared test worker before its SDK mock.
vi.hoisted(() => {
  vi.resetModules();
});

vi.mock('@simplewebauthn/browser', () => ({
  sendSignal: vi.fn().mockResolvedValue(undefined),
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
  browserSupportsWebAuthn: () => true,
  browserSupportsWebAuthnAutofill: async () => true,
  WebAuthnAbortService: { cancelCeremony: vi.fn() },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('cancels passkey registration immediately when the session changes', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof webauthn.startRegistration>>) => void;

  vi.mocked(webauthn.startRegistration).mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const request = vi
    .fn()
    .mockResolvedValue({ challengeId: 'synthetic-challenge', options: { challenge: 'synthetic-options' } });
  const cancellation = new AbortController();

  TestBed.configureTestingModule({
    providers: [
      { provide: Session, useValue: { cancellation: () => cancellation.signal } },
      Passkeys,
      { provide: AuthHttp, useValue: { request } },
    ],
  });
  const api = TestBed.inject(Passkeys);
  const operation = api.register('demo@example.test');
  const rejected = expect(operation).rejects.toMatchObject({ name: 'AbortError' });

  await vi.waitFor(() => expect(webauthn.startRegistration).toHaveBeenCalledOnce());

  vi.mocked(webauthn.WebAuthnAbortService.cancelCeremony).mockClear();
  cancellation.abort();
  expect(webauthn.WebAuthnAbortService.cancelCeremony).toHaveBeenCalledOnce();
  resolve({} as Awaited<ReturnType<typeof webauthn.startRegistration>>);

  await rejected;

  expect(request).toHaveBeenCalledTimes(1);
});

it('cancels conditional autofill before another authentication can complete', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof webauthn.startAuthentication>>) => void;

  vi.mocked(webauthn.startAuthentication).mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const request = vi
    .fn()
    .mockResolvedValue({ challengeId: 'synthetic-challenge', options: { challenge: 'synthetic-options' } });

  TestBed.configureTestingModule({
    providers: [
      { provide: Session, useValue: { cancellation: () => new AbortController().signal } },
      Passkeys,
      { provide: AuthHttp, useValue: { request } },
    ],
  });
  const api = TestBed.inject(Passkeys);
  const operation = api.authenticate(true);
  const rejected = expect(operation).rejects.toMatchObject({ name: 'AbortError' });

  await vi.waitFor(() => expect(webauthn.startAuthentication).toHaveBeenCalledOnce());

  api.cancel();
  resolve({} as Awaited<ReturnType<typeof webauthn.startAuthentication>>);

  await rejected;

  expect(request).toHaveBeenCalledTimes(1);
});

it.each([undefined, '', 'AQ'])(
  'returns the verified full session without sending credential manager updates (user handle %j)',
  async (userHandle) => {
    const session = { access: 'full', user: { id: 'synthetic-owner', email: 'synthetic@example.test' } };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ challengeId: 'synthetic-challenge', options: { rpId: 'localhost' } })
      .mockResolvedValueOnce(session);

    const assertion = userHandle === undefined ? {} : { response: { userHandle } };

    vi.mocked(webauthn.startAuthentication).mockResolvedValue(assertion as never);
    TestBed.configureTestingModule({
      providers: [
        Passkeys,
        { provide: Session, useValue: { cancellation: () => new AbortController().signal } },
        { provide: AuthHttp, useValue: { request } },
      ],
    });

    await expect(TestBed.inject(Passkeys).authenticate()).resolves.toBe(session);

    const body = request.mock.calls[1][2];
    const encoded = JSON.parse(JSON.stringify(body));

    if (userHandle === 'AQ') {
      expect(encoded.response.response.userHandle).toBe(userHandle);
    } else {
      expect(encoded.response.response).not.toHaveProperty('userHandle');
    }

    expect(webauthn.sendSignal).not.toHaveBeenCalled();
  },
);
