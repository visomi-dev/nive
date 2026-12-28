import { HttpClient, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { CSP_NONCE, Component, computed, signal, type Type } from '@angular/core';
import { Router, provideRouter } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import type { SessionSnapshot, SessionView } from '@nive/web-angular/auth/session/models';
import { anonymousSession, Session } from '@nive/web-angular/auth/session/session';
import { Google } from '@nive/web-angular/auth/google/google';
import { GoogleButton } from '@nive/web-angular/auth/google/google-button/google-button';

import { SignIn } from '../passkeys/sign-in/sign-in';
import { SignUp } from '../passkeys/sign-up/sign-up';

const session: SessionView = {
  authenticated: true,
  user: { id: 'synthetic', email: 'demo@example.test', emailVerified: true },
  access: 'full',
  method: 'google',
  nextStep: null,
  csrfToken: 'synthetic-rotated',
};
let callback: (result: { credential: string }) => void;
const initialize = vi.fn((options: { callback: typeof callback }) => {
  callback = options.callback;
});
const renderButton = vi.fn();
const disconnect = vi.fn();
let cancellation: AbortController;
let snapshot: ReturnType<typeof signal<SessionSnapshot>>;

beforeEach(() => {
  cancellation = new AbortController();
  snapshot = signal(anonymousSession);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(320);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      disconnect = disconnect;

      observe(): void {
        /* The browser suite exercises resize delivery. */
      }
    },
  );

  vi.stubGlobal('google', { accounts: { id: { initialize, renderButton, cancel: vi.fn() } } });
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      AuthHttp,
      Google,
      Journey,
      {
        provide: Session,
        useValue: {
          accept: (value: SessionView) => snapshot.set(value),
          load: vi.fn().mockResolvedValue(undefined),
          token: vi.fn().mockResolvedValue('synthetic-csrf'),
          operationVersion: () => 0,
          cancellation: () => cancellation.signal,
          snapshot,
          full: computed(() => snapshot().access === 'full'),
          status: () => 'ready',
          providers: () => ({ google: { enabled: true } }),
          providersLoading: () => false,
        },
      },
    ],
  });
});

@Component({ template: '' })
class Destination {}

const emailChallenge = { flowId: 'synthetic-email-flow', factor: 'email', expiresAt: '2099-01-01T00:00:00Z' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

async function startSignIn(page: Type<SignIn | SignUp>) {
  const fixture = TestBed.createComponent(page);
  const http = TestBed.inject(HttpTestingController);
  const root = fixture.nativeElement as HTMLElement;
  const status = () => root.querySelector('app-google-progress app-centered-loader [role="status"]');

  fixture.detectChanges();

  const alternatives = [...root.querySelectorAll('a[app-action-row]')];

  expect(alternatives.map((row) => row.textContent?.trim())).toEqual([
    page === SignUp ? 'Use a password' : 'Sign in with a password',
    'Use fingerprint, face or PIN',
  ]);

  const start = await vi.waitFor(() => http.expectOne('/api/auth/google/start'));

  start.flush({ flowId: 'synthetic-flow', clientId: 'synthetic-client', nonce: 'synthetic-nonce' });

  await fixture.whenStable();

  await vi.waitFor(() => expect(renderButton).toHaveBeenCalledOnce());

  expect(status()?.textContent?.trim() ?? '').toBe('');

  callback({ credential: 'synthetic-id-token' });

  const complete = await vi.waitFor(() => http.expectOne('/api/auth/google/complete'));

  fixture.detectChanges();

  const expectProgress = () => {
    expect(status()?.textContent?.trim()).toBe('Signing in with Google…');
    expect(root.querySelector('app-google-button')?.closest('[inert]')?.classList.contains('invisible')).toBe(true);
    expect(root.querySelectorAll('[inert] a[app-action-row]')).toHaveLength(alternatives.length);
    expect(document.activeElement).toBe(root.querySelector('h1'));
  };

  expect(root.querySelector('app-google-button [aria-busy="true"]')).not.toBeNull();
  expect(root.querySelector('app-google-button [appUI="loader"]')).not.toBeNull();
  expect(root.querySelector('app-google-button [role="status"]')?.textContent?.trim()).toBe('Signing in with Google…');
  expect(root.querySelector('app-google-button')?.closest('[inert]')).toBeNull();

  return { fixture, root, status, complete, expectProgress };
}

describe.each([
  ['sign-in', SignIn],
  ['sign-up', SignUp],
] as const)('%s Google completion', (_name, page) => {
  it.each([
    ['home', session],
    ['auth/google/verify-email', emailChallenge],
    ['auth/google/confirm', { ...emailChallenge, factor: 'account', methods: { passkey: true, password: true } }],
  ] as const)('keeps progress visible while navigating to %s', async (path, result) => {
    const router = TestBed.inject(Router);
    const guard = deferred<boolean>();
    const lazy = deferred<typeof Destination>();
    const canActivate = vi.fn(() => guard.promise);
    const loadComponent = vi.fn(() => lazy.promise);

    router.resetConfig([{ path, canActivate: [canActivate], loadComponent }]);

    const { fixture, complete, expectProgress, status } = await startSignIn(page);

    complete.flush(result);

    await vi.waitFor(() => expect(canActivate).toHaveBeenCalledOnce());

    fixture.detectChanges();
    expectProgress();

    guard.resolve(true);

    await vi.waitFor(() => expect(loadComponent).toHaveBeenCalledOnce());

    fixture.detectChanges();
    expectProgress();

    lazy.resolve(Destination);

    await fixture.whenStable();

    expect(router.url).toBe(`/${path}`);
    expect(status()?.textContent?.trim() ?? '').toBe('');
  });

  it('restores the options and Google retry after a completion request fails', async () => {
    const { root, complete, status } = await startSignIn(page);

    complete.flush({ error: 'google_token_invalid' }, { status: 401, statusText: 'Unauthorized' });

    await vi.waitFor(() => expect(status()?.textContent?.trim() ?? '').toBe(''));

    expect(root.querySelector('app-google-button')?.closest('[inert]')).toBeNull();

    await vi.waitFor(() =>
      expect(root.querySelector('[role="alert"]')?.textContent).toContain('We couldn’t verify these details.'),
    );

    expect(root.querySelector('app-google-button button')?.textContent).toContain('Try Google again');
    expect(document.activeElement).toBe(root.querySelector('[role="alert"]'));
  });

  it('restores retry and error feedback when the verification navigation is canceled', async () => {
    TestBed.inject(Router).resetConfig([
      { path: 'auth/google/verify-email', canActivate: [() => false], component: Destination },
    ]);

    const { root, complete, status } = await startSignIn(page);

    complete.flush(emailChallenge);

    await vi.waitFor(() => expect(status()?.textContent?.trim() ?? '').toBe(''));

    expect(root.querySelector('app-google-button')?.closest('[inert]')).toBeNull();

    await vi.waitFor(() =>
      expect(root.querySelector('[role="alert"]')?.textContent).toContain(
        "That didn't work. Try again or sign in another way.",
      ),
    );

    expect(root.querySelector('app-google-button button')?.textContent).toContain('Try Google again');
  });

  it('offers to continue the signed-in session after its navigation is canceled', async () => {
    const router = TestBed.inject(Router);
    const canActivate = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);

    router.resetConfig([{ path: 'home', canActivate: [canActivate], component: Destination }]);

    const { root, complete, status } = await startSignIn(page);

    complete.flush(session);

    await vi.waitFor(() => expect(status()?.textContent?.trim() ?? '').toBe(''));

    await vi.waitFor(() =>
      expect(root.querySelector('[role="alert"]')?.textContent).toContain(
        "That didn't work. Try again or sign in another way.",
      ),
    );

    const button = root.querySelector('button');

    expect(button?.textContent?.trim()).toBe('Continue');

    button?.click();

    await vi.waitFor(() => expect(router.url).toBe('/home'));
  });
});

afterEach(() => {
  TestBed.inject(HttpTestingController).verify();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('uses the server nonce and submits a Google credential only once', async () => {
  const api = TestBed.inject(Google);
  const http = TestBed.inject(HttpTestingController);
  const complete = vi.fn();
  const failed = vi.fn();
  const processing = vi.fn();
  let allowed = false;
  const ready = api.button(document.createElement('div'), 'login', {
    complete,
    failed,
    allowed: () => allowed,
    processing,
  });

  await Promise.resolve();

  const start = http.expectOne('/api/auth/google/start');

  expect(start.request.body).toEqual({ intent: 'login' });
  start.flush({
    flowId: 'synthetic-flow',
    expiresAt: '2099-01-01T00:00:00Z',
    clientId: 'synthetic-client',
    nonce: 'synthetic-nonce',
  });

  await ready;

  TestBed.tick();

  expect(initialize).toHaveBeenCalledWith(
    expect.objectContaining({ nonce: 'synthetic-nonce', client_id: 'synthetic-client', auto_select: false }),
  );

  expect(renderButton).toHaveBeenCalledOnce();
  callback({ credential: 'synthetic-blocked' });
  http.expectNone('/api/auth/google/complete');
  allowed = true;
  callback({ credential: 'synthetic-id-token' });
  callback({ credential: 'synthetic-duplicate' });

  await Promise.resolve();

  const verification = http.expectOne('/api/auth/google/complete');

  expect(verification.request.body).toEqual({ flowId: 'synthetic-flow', idToken: 'synthetic-id-token' });
  verification.flush(session);

  await vi.waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith(session));

  expect(failed).not.toHaveBeenCalled();
  expect(processing.mock.calls).toEqual([[true], [false]]);
});

it('releases reauthentication and permits a new Google attempt after session invalidation', async () => {
  const api = TestBed.inject(Google);
  const http = TestBed.inject(HttpTestingController);
  const complete = vi.fn();
  const failed = vi.fn();
  const processing = vi.fn();
  const element = document.createElement('div');
  const render = async (flowId: string) => {
    const ready = api.button(element, 'reauth', { complete, failed, processing });

    await Promise.resolve();

    http.expectOne('/api/auth/google/start').flush({
      flowId,
      clientId: 'synthetic-client',
      nonce: 'synthetic-nonce',
    });

    await ready;

    TestBed.tick();
  };

  await render('first');

  const staleCallback = callback;

  staleCallback({ credential: 'synthetic-old' });

  await Promise.resolve();

  const first = http.expectOne('/api/auth/google/complete');

  const previous = cancellation;

  cancellation = new AbortController();
  previous.abort();

  expect(first.cancelled).toBe(true);
  expect(processing.mock.calls).toEqual([[true], [false]]);
  expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'AbortError' }));

  await render('second');

  staleCallback({ credential: 'synthetic-old' });
  callback({ credential: 'synthetic-new' });

  await Promise.resolve();

  const second = http.expectOne('/api/auth/google/complete');

  expect(second.request.body).toEqual({ flowId: 'second', idToken: 'synthetic-new' });
  second.flush(session);

  await vi.waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith(session));

  expect(processing.mock.calls).toEqual([[true], [false], [true], [false]]);
  expect(failed).toHaveBeenCalledOnce();
});

it('does not complete a Google callback after its owning view is destroyed', async () => {
  const api = TestBed.inject(Google);
  const http = TestBed.inject(HttpTestingController);
  const complete = vi.fn();
  const failed = vi.fn();
  const ready = api.button(document.createElement('div'), 'reauth', { complete, failed });

  await Promise.resolve();

  http
    .expectOne('/api/auth/google/start')
    .flush({ flowId: 'synthetic-flow', clientId: 'synthetic-client', nonce: 'synthetic-nonce' });

  await ready;

  TestBed.tick();

  const destroy = TestBed.inject(HttpClient);

  expect(destroy).toBeDefined();
  TestBed.resetTestingModule();
  expect(disconnect).toHaveBeenCalledOnce();
  callback({ credential: 'synthetic-id-token' });
  expect(complete).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
  http.expectNone('/api/auth/google/complete');
  TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
});

it('loads the localized provider script with the Angular CSP nonce', async () => {
  vi.stubGlobal('google', undefined);
  TestBed.overrideProvider(CSP_NONCE, { useValue: 'synthetic-angular-nonce' });
  const api = TestBed.inject(Google);
  const http = TestBed.inject(HttpTestingController);
  const ready = api.button(document.createElement('div'), 'login', { complete: vi.fn(), failed: vi.fn() });

  await Promise.resolve();

  http.expectOne('/api/auth/google/start').flush({
    flowId: 'synthetic-flow',
    clientId: 'synthetic-client',
    nonce: 'synthetic-provider-nonce',
  });

  await vi.waitFor(() =>
    expect(document.querySelector('script[src="https://accounts.google.com/gsi/client?hl=en"]')).not.toBeNull(),
  );

  const script = document.querySelector<HTMLScriptElement>(
    'script[src="https://accounts.google.com/gsi/client?hl=en"]',
  )!;

  try {
    expect(script.nonce).toBe('synthetic-angular-nonce');
    vi.stubGlobal('google', { accounts: { id: { initialize, renderButton, cancel: vi.fn() } } });
    script.dispatchEvent(new Event('load'));

    await ready;

    TestBed.tick();

    expect(renderButton).toHaveBeenCalledOnce();
  } finally {
    script.remove();
  }
});

it('starts each Google link with a fresh confirmation and ignores a spent callback', async () => {
  const http = TestBed.inject(HttpTestingController);
  const completed = vi.fn();
  const firstProof = { operationId: 'first-operation', verifier: 'first-verifier' };
  const secondProof = { operationId: 'second-operation', verifier: 'second-verifier' };

  async function openLink(proof: typeof firstProof, flowId: string, nonce: string) {
    const fixture = TestBed.createComponent(GoogleButton);

    fixture.componentRef.setInput('intent', 'link');
    fixture.componentRef.setInput('proof', proof);
    fixture.componentInstance.completed.subscribe(completed);
    fixture.detectChanges();

    const start = await vi.waitFor(() => http.expectOne('/api/auth/google/start'));

    expect(start.request.body).toEqual({ intent: 'link', proof });
    start.flush({ flowId, clientId: 'synthetic-client', nonce });

    await fixture.whenStable();

    await vi.waitFor(() => expect(initialize).toHaveBeenLastCalledWith(expect.objectContaining({ nonce })));

    return fixture;
  }

  const firstFixture = await openLink(firstProof, 'first-link', 'first-nonce');
  const firstCallback = callback;

  firstCallback({ credential: 'first-account' });

  const first = await vi.waitFor(() => http.expectOne('/api/auth/google/complete'));

  first.flush(session);

  await vi.waitFor(() => expect(completed).toHaveBeenCalledExactlyOnceWith(session));

  http.expectNone('/api/auth/google/start');
  firstFixture.destroy();

  const secondFixture = await openLink(secondProof, 'second-link', 'second-nonce');

  firstCallback({ credential: 'stale-first-account' });
  callback({ credential: 'second-account' });

  const second = await vi.waitFor(() => http.expectOne('/api/auth/google/complete'));

  expect(second.request.body).toEqual({ flowId: 'second-link', idToken: 'second-account' });
  second.flush(session);

  await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(2));

  secondFixture.destroy();

  http.expectNone('/api/auth/google/start');
});
