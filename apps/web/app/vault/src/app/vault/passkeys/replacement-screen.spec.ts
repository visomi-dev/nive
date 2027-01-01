import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { ChangeProof } from '@nive/web-angular/auth/shared/change-proof/change-proof';
import { Action } from '@nive/web-angular/auth/shared/action';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import type { WrappingContext } from '@visomi-stack/shared-db';

import { VaultWorkspaces } from '../../db/vault-workspaces';
import { CombinedPasskey } from '../../shared/passkey/combined-passkey';
import { VaultSession } from '../../shared/vault/vault-session';

import { UnlockPasskeys } from './passkeys';
import { ReplacementLocal } from './replacement-local';
import { ReplacementScreen } from './replacement-screen';
import { UnlockPasskeyDirectory } from './unlock-passkey-directory';

const scope = {
  tenantId: 'tenant',
  scopeId: 'vault',
  objectId: 'profile',
  kind: 'personal',
  generation: 1,
  words: false,
};
const binding = { method: 'pin-argon2id', key: { generation: 1 } } as WrappingContext;
const entryControls = ['Open vault setup', 'Rename passkey', 'Remove passkey'];

async function setup(availability = { email: false, totp: false }) {
  const expiry = Date.now() + 60_000;
  const expiresAt = new Date(expiry).toISOString();
  const rpId = window.location.hostname;
  const oldAssertion = { challengeId: 'old', options: { rpId, challenge: 'AQ' }, expiresAt };
  const newAssertion = { challengeId: 'candidate', options: { rpId, challenge: 'Ag' }, expiresAt };
  const creation = {
    rp: { id: rpId, name: 'Test' },
    user: { id: 'AQ', name: 'Synthetic', displayName: 'Synthetic' },
    challenge: 'Aw',
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  };
  const raw = Uint8Array.of(1).buffer;
  const key = {
    id: 'new-passkey',
    rawId: raw,
    type: 'public-key',
    response: { clientDataJSON: raw, attestationObject: raw, authenticatorData: raw, signature: raw },
    getClientExtensionResults: () => ({}),
  };
  const create = vi.fn<CredentialsContainer['create']>().mockResolvedValue(key);
  const get = vi.fn<CredentialsContainer['get']>().mockResolvedValue(key);

  vi.stubGlobal('isSecureContext', true);
  Object.defineProperty(window.navigator, 'credentials', { configurable: true, value: { create, get } });
  const cancellation = new AbortController();
  const lock = new AbortController();
  const explicitLockVersion = signal(0);
  const version = signal(0);
  const user = signal({ id: 'owner' });
  const usePin = vi.fn<ReplacementLocal['usePin']>().mockResolvedValue(undefined);
  const expirePins = vi.fn<() => void>();
  const view: Window = window;
  const setTimeout = view.setTimeout.bind(view);
  const timer = vi.spyOn(view, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    if (delay === 5 * 60_000 && typeof callback === 'function') {
      expirePins.mockImplementation(() => callback(...args));

      return 0;
    }

    return setTimeout(callback, delay, ...args);
  });
  const replace = vi.fn(async (step: string, _body: object, _signal: AbortSignal) => {
    switch (step) {
      case 'start':
        return { operationId: 'replacement', assertion: oldAssertion, expiresAt };
      case 'proof':
        return { vaults: [scope], expiresAt };
      case 'registration/options':
        return { challengeId: 'registration', options: creation };
      case 'registration/verify':
        return newAssertion;
      default:
        return undefined;
    }
  });

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: SurfaceLinks, useValue: { href: (_surface: string, path: string) => path } },
      { provide: Session, useValue: { user, operationVersion: version, cancellation: () => cancellation.signal } },
      { provide: VaultSession, useValue: { explicitLockVersion, cancellation: () => lock.signal } },
    ],
  })
    .overrideComponent(UnlockPasskeys, {
      set: {
        providers: [
          Action,
          { provide: ChangeProof, useValue: { intent: () => null, restore: () => ({ fragment: '' }) } },
          {
            provide: UnlockPasskeyDirectory,
            useValue: {
              get: async () => ({
                id: 'row',
                credentialId: 'old-passkey',
                label: 'Old device',
                labelIsCustom: true,
                createdAt: expiresAt,
                lastUsedAt: null,
                backupEligible: false,
                backupState: false,
              }),
            },
          },
        ],
      },
    })
    .overrideComponent(ReplacementScreen, {
      set: {
        providers: [
          Action,
          { provide: CombinedPasskey, useValue: { replace, replacementProofs: async () => availability } },
          {
            provide: ReplacementLocal,
            useValue: {
              usePin,
              localScopes: async () => [],
              binding: async () => binding,
              alternate: async () => undefined,
            },
          },
          {
            provide: VaultWorkspaces,
            useValue: {
              load: async () => undefined,
              page: () => undefined,
              verifyTargetProducts: async () => undefined,
            },
          },
        ],
      },
    });

  const fixture = TestBed.createComponent(UnlockPasskeys);
  const host: HTMLElement = fixture.nativeElement;
  const render = async () => {
    fixture.detectChanges();

    await fixture.whenStable();

    fixture.detectChanges();
  };
  const control = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement | HTMLAnchorElement>('button, a')].find(
      (item) => item.textContent?.trim() === label,
    );
  const actionsSettled = () =>
    vi.waitFor(async () => {
      await render();

      const replacement = fixture.debugElement.query(By.directive(ReplacementScreen));

      expect(replacement.injector.get(Action).busy()).toBe(false);
    });
  const click = async (label: string) => {
    await vi.waitFor(async () => {
      await render();

      const button = control(label) as HTMLButtonElement | undefined;

      expect(button?.disabled, label).toBe(false);
    });

    control(label)!.click();

    await actionsSettled();
  };
  const codeInput = () => host.querySelector<HTMLInputElement>('#verification-code');
  const verify = async (code: string) => {
    const input = codeInput()!;

    input.value = code;
    input.dispatchEvent(new Event('input'));

    await click('Verify');
  };
  const pin = async (value = '048261') => {
    const input = host.querySelector<HTMLInputElement>('#replace-pin-vault')!;

    input.value = value;
    input.dispatchEvent(new Event('input'));

    await actionsSettled();
  };
  const checkVaults = async () => {
    await click('Replace passkey');

    await click('Use your current passkey');

    await pin();
  };

  await render();

  return {
    fixture,
    host,
    control,
    click,
    codeInput,
    verify,
    pin,
    render,
    checkVaults,
    usePin,
    replace,
    create,
    get,
    expiry,
    timer,
    expirePins,
    cancellation,
    lock,
    explicitLockVersion,
    user,
    version,
  };
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window.navigator, 'credentials');
  window.localStorage.removeItem('nive:g1:nive:replace-passkey:owner');
});

it.each([
  { email: true, totp: false },
  { email: false, totp: true },
  { email: false, totp: false },
])('shows only eligible proof choices ($email email, $totp authenticator)', async (availability) => {
  const { click, control } = await setup(availability);

  expect(entryControls.every((label) => control(label))).toBe(true);

  await click('Replace passkey');

  expect(entryControls.every((label) => !control(label))).toBe(true);
  expect(Boolean(control('Send a code by email'))).toBe(availability.email);
  expect(Boolean(control('Use your authenticator app'))).toBe(availability.totp);
  expect(control('Use your current passkey')).toBeDefined();

  if (availability.email || availability.totp) {
    await click(availability.email ? 'Send a code by email' : 'Use your authenticator app');

    expect(control('Verify')).toBeDefined();
    expect(entryControls.every((label) => !control(label))).toBe(true);
  }

  await click('Cancel');

  expect(entryControls.every((label) => control(label))).toBe(true);
});

const refusedCode = new HttpErrorResponse({ status: 400, error: { error: 'verification_failed' } });

it.each([
  { kind: 'email', choice: 'Send a code by email' },
  { kind: 'totp', choice: 'Use your authenticator app' },
])('accepts a correct $kind code after a wrong one in the same operation', async ({ kind, choice }) => {
  const { click, codeInput, host, replace, verify } = await setup({ email: kind === 'email', totp: kind === 'totp' });

  await click('Replace passkey');

  await click(choice);

  replace.mockRejectedValueOnce(refusedCode);

  await verify('000000');

  expect(host.textContent).toContain('We couldn’t verify these details.');
  expect(codeInput()?.value).toBe('');
  expect(codeInput()?.disabled).toBe(false);

  await verify('123456');

  expect(host.textContent).toContain('Each vault needs a PIN');
  expect(replace.mock.calls.map(([step, body]) => [step, body])).toEqual([
    ['start', { proof: kind }],
    ['proof', { operationId: 'replacement', proof: { kind, code: '000000' } }],
    ['proof', { operationId: 'replacement', proof: { kind, code: '123456' } }],
  ]);
});

it('retries the same operation after losing the network response to a code', async () => {
  const { click, codeInput, host, replace, verify } = await setup({ email: true, totp: false });

  await click('Replace passkey');

  await click('Send a code by email');

  replace.mockRejectedValueOnce(new HttpErrorResponse({ status: 0 }));

  await verify('123456');

  expect(host.textContent).toContain('We couldn’t connect to the sign-in service.');
  expect(codeInput()?.value).toBe('');
  expect(codeInput()?.disabled).toBe(false);

  await verify('123456');

  expect(host.textContent).toContain('Each vault needs a PIN');
  expect(replace.mock.calls.map(([step]) => step)).toEqual(['start', 'proof', 'proof']);
  expect(replace.mock.calls[2][1]).toEqual(replace.mock.calls[1][1]);
});

it.each(['expiry', 'attempt limit', 'changed credential'])('ends the code step after %s', async (reason) => {
  const { click, codeInput, host, replace, verify, expiry } = await setup({ email: true, totp: false });

  await click('Replace passkey');

  await click('Send a code by email');

  if (reason === 'expiry') {
    vi.spyOn(Date, 'now').mockReturnValue(expiry);
  } else if (reason === 'changed credential') {
    replace.mockRejectedValueOnce(new HttpErrorResponse({ status: 409, error: { error: 'replacement_unavailable' } }));
  } else {
    for (let attempt = 0; attempt < 4; attempt++) {
      replace.mockRejectedValueOnce(refusedCode);

      await verify('000000');

      expect(codeInput()?.value).toBe('');
      expect(codeInput()?.disabled).toBe(false);
    }

    replace.mockRejectedValueOnce(refusedCode);
  }

  await verify('000000');

  expect(codeInput()).toBeNull();
  expect(host.textContent).toContain('Choose how to confirm it’s you.');
  expect(host.textContent).toContain(
    reason === 'expiry' ? 'This request expired. Start again.' : 'Start the passkey replacement again.',
  );

  expect(replace).toHaveBeenLastCalledWith('cancel', { operationId: 'replacement' }, expect.any(AbortSignal));
});

it('keeps the proof, verified PIN and unused assertion across dismissed prompts', async () => {
  const { control, click, pin, replace, usePin, host, create, get } = await setup();
  const requestedChallenges = () => get.mock.calls.map(([options]) => options?.publicKey?.challenge);

  get.mockRejectedValueOnce(new DOMException('', 'NotAllowedError'));

  await click('Replace passkey');

  await click('Use your current passkey');

  expect(host.textContent).toContain('Passkey prompt closed. Try again.');

  await click('Use your current passkey');

  expect(requestedChallenges()).toEqual([Uint8Array.of(1).buffer, Uint8Array.of(1).buffer]);
  expect(entryControls.every((label) => !control(label))).toBe(true);

  await pin();

  const verified = usePin.mock.calls[0][1];

  await click('Check vaults');

  create
    .mockRejectedValueOnce(new DOMException('', 'TimeoutError'))
    .mockRejectedValueOnce(new DOMException('', 'InvalidStateError'));

  await click('Create new passkey');

  expect(host.textContent).toContain('Passkey prompt closed. Try again.');

  await click('Create new passkey');

  expect(host.textContent).toContain('Choose another device or passkey provider.');
  expect(entryControls.every((label) => !control(label))).toBe(true);

  await click('Create new passkey');

  get.mockRejectedValueOnce(new DOMException('', 'NotAllowedError'));

  await click('Confirm new passkey');

  expect(host.textContent).toContain('Passkey prompt closed. Try again.');
  expect([...verified]).toEqual([...new TextEncoder().encode('048261')]);
  expect(entryControls.every((label) => !control(label))).toBe(true);
  expect(replace.mock.calls.map(([step]) => step)).toEqual([
    'start',
    'proof',
    'registration/options',
    'registration/options',
    'registration/options',
    'registration/verify',
  ]);

  await click('Confirm new passkey');

  expect(requestedChallenges().slice(-2)).toEqual([Uint8Array.of(2).buffer, Uint8Array.of(2).buffer]);
  expect(replace).toHaveBeenLastCalledWith(
    'commit',
    expect.objectContaining({ challengeId: 'candidate' }),
    expect.any(AbortSignal),
  );

  expect(usePin).toHaveBeenCalledTimes(2);
  expect([...verified]).toEqual([0, 0, 0, 0, 0, 0]);
  expect(host.textContent).toContain('You replaced your passkey.');
  expect(entryControls.every((label) => control(label))).toBe(true);
});

it.each(['refusal', 'expiry', 'identity change'])('ends the operation and wipes the PIN after %s', async (reason) => {
  const { host, click, checkVaults, usePin, expiry, version, user, replace, create } = await setup();

  await checkVaults();

  await click('Check vaults');

  switch (reason) {
    case 'refusal':
      replace.mockRejectedValueOnce(new HttpErrorResponse({ status: 409, error: { error: 'verification_failed' } }));
      break;
    case 'expiry':
      vi.spyOn(Date, 'now').mockReturnValue(expiry);
      break;
    case 'identity change':
      user.set({ id: 'another-owner' });
      version.update((current) => current + 1);
      break;
  }

  await click('Create new passkey');

  expect(host.textContent).toContain('Choose how to confirm it’s you.');
  expect([...usePin.mock.calls[0][1]]).toEqual([0, 0, 0, 0, 0, 0]);
  expect(create).not.toHaveBeenCalled();
});

it.each(['lock', 'sign-out', 'pagehide', 'timeout', 'destroy'])('wipes verified PIN bytes on %s', async (event) => {
  const { fixture, host, checkVaults, usePin, render, expirePins, timer, lock, explicitLockVersion, cancellation } =
    await setup();

  await checkVaults();

  expect(host.textContent).toContain('PIN confirmed.');
  const verified = usePin.mock.calls[0][1];

  switch (event) {
    case 'lock':
      lock.abort();
      explicitLockVersion.update((value) => value + 1);
      break;
    case 'sign-out':
      cancellation.abort();
      break;
    case 'pagehide':
      window.dispatchEvent(new Event('pagehide'));
      break;
    case 'timeout':
      expect(timer).toHaveBeenCalledWith(expect.any(Function), 5 * 60_000);
      expirePins();
      break;
    case 'destroy':
      fixture.destroy();
      break;
  }

  if (event !== 'destroy') {
    await render();

    expect(host.textContent).not.toContain('PIN confirmed.');
  }

  expect([...verified]).toEqual([0, 0, 0, 0, 0, 0]);
});
