import { HttpErrorResponse } from '@angular/common/http';
import { By } from '@angular/platform-browser';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NavigationCancel, NavigationStart, Router, provideRouter, type Event as RouterEvent } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { LinkButton } from '@nive/web-angular/ui';
import { VaultError } from '@visomi-stack/shared-db';
import { Subject } from 'rxjs';

import {
  RecoveryCopiesMissing,
  RecoveryCopiesRateLimited,
  RecoveryWordsRejected,
} from '../../db/example-vault-recovery';
import { UnlockCapabilities } from '../../shared/vault/unlock-capabilities';
import { VaultPinRecoveryLimit } from '../../db/vault-pin-recovery';
import type { PinRetirementDeferral } from '../../db/vault-pin-retirement';
import { VaultWorkspace } from '../../db/vault-workspace';

import { PinRecoveryReview } from './pin-recovery-review/pin-recovery-review';
import { PinRetirement } from './pin-retirement/pin-retirement';
import { VaultPinResetAccess } from './pin-reset-access';
import { VaultPinReset } from './pin-reset';

const address = { tenantId: 'selected-tenant', scopeId: 'selected-scope', objectId: 'selected-object' };
const target = { ...address, product: 'synthetic-example' as const };
const words = 'abacus '.repeat(12).trim();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

async function setup({ passkey = false, verificationError }: { passkey?: boolean; verificationError?: Error } = {}) {
  vi.clearAllMocks();
  const controller = new AbortController();
  const cancellation = signal(controller.signal);
  const user = signal({ id: 'signed-in-owner' });
  const verify = vi.fn<VaultPinResetAccess['verify']>().mockResolvedValue(undefined);
  const routeEvents = new Subject<RouterEvent>();
  const check = vi.fn<VaultPinResetAccess['check']>();
  const openVault = vi.fn<VaultPinResetAccess['open']>().mockResolvedValue(undefined);
  const access = { verify, check, open: openVault, hasPasskey: async () => passkey };

  if (verificationError) {
    verify.mockRejectedValueOnce(verificationError);
  }

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: Session,
        useValue: {
          user,
          full: () => true,
          cancellation,
        },
      },
      {
        provide: SurfaceLinks,
        useValue: { reauthenticate: (returnTo: string) => `/verify?returnTo=${encodeURIComponent(returnTo)}` },
      },
      { provide: UnlockCapabilities, useValue: { prf: () => 'available' } },
    ],
  }).overrideComponent(VaultPinReset, {
    set: { providers: [{ provide: VaultPinResetAccess, useValue: access }] },
  });

  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);

  vi.spyOn(router, 'events', 'get').mockReturnValue(routeEvents);

  const fixture = TestBed.createComponent(VaultPinReset);

  fixture.componentRef.setInput('target', target);
  fixture.componentRef.setInput('destination', '/household');

  const host: HTMLElement = fixture.nativeElement;
  const render = async () => {
    fixture.detectChanges();

    await fixture.whenStable();

    fixture.detectChanges();
  };
  const write = (id: string, value: string) => {
    const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)!;

    input.value = value;
    input.dispatchEvent(new Event('input'));
  };
  const click = async (text: string) => {
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === text);

    expect(button).toBeDefined();
    button!.click();

    await render();
  };
  const submit = async (value = words) => {
    write('pin-reset-words', value);

    await click('Check my words');
  };
  const typePin = async (pin: string, confirmation = pin) => {
    write('pin-reset-new', pin);
    write('pin-reset-confirm', confirmation);

    await click('Save new PIN');
  };

  await render();

  return {
    fixture,
    host,
    controller,
    cancellation,
    user,
    verify,
    check,
    openVault,
    navigate,
    routeEvents,
    render,
    submit,
    click,
    typePin,
  };
}

const reauthentication = () => new HttpErrorResponse({ status: 401, error: { error: 'reauthentication_required' } });

it('keeps words in a native field with private input settings and validates before preflight', async () => {
  const { host, submit, check } = await setup();

  await submit('abacus');

  expect(host.querySelector('textarea')?.getAttribute('autocomplete')).toBe('off');
  expect(host.querySelector('textarea')?.getAttribute('aria-describedby')).toBe('pin-reset-words-error');
  expect(host.textContent).toContain('Enter all 12 recovery words.');
  expect(check).not.toHaveBeenCalled();

  await submit(words.replace('abacus', 'notaword'));

  expect(host.textContent).toContain('Word 1 isn’t on the recovery word list.');
  expect(check).not.toHaveBeenCalled();
});

it.each([
  [new RecoveryWordsRejected(), 'We couldn’t use those words.'],
  [new HttpErrorResponse({ status: 0 }), 'Check your internet connection'],
  [new VaultError('revision-conflict'), 'This vault changed in another tab.'],
  [new DOMException('', 'TimeoutError'), 'Time ran out.'],
  [new Error(), 'We couldn’t change your PIN.'],
])('gives a next step for %s and clears the words', async (error, message) => {
  const { host, submit, check, render } = await setup();

  check.mockRejectedValueOnce(error);

  await submit();

  await render();

  expect(host.textContent).toContain(message);
  expect(host.querySelector('textarea')?.value).toBe('');
  expect(check).toHaveBeenCalledOnce();
});

it.each([
  [new RecoveryCopiesMissing(), 'There’s no backup for this vault.', false],
  [new RecoveryCopiesRateLimited(), 'Wait ten minutes before trying again.', false],
  [new VaultPinRecoveryLimit('history'), 'This vault has reached its limit of 64 past keys.', false],
  [new VaultPinRecoveryLimit('devices'), 'This vault has 64 devices and backups.', true],
])('offers a primary link and an appropriate retry for %s', async (error, message, canRetry) => {
  const { fixture, host, submit, check, click } = await setup();

  check.mockRejectedValueOnce(error);

  await submit();

  const link = fixture.debugElement.query(By.directive(LinkButton));

  expect(link.injector.get(LinkButton).variant()).toBe('primary');
  expect(link.nativeElement.textContent.trim()).toBe('Link a device');
  expect(host.querySelector('form')).toBeNull();
  expect(host.textContent).toContain(message);
  expect(host.textContent).toContain('Cancel');
  expect(host.textContent).not.toContain('Enter your 12 words.');

  if (canRetry) {
    await click('Try again');

    expect(host.querySelector('textarea')?.value).toBe('');
    expect(check).toHaveBeenCalledOnce();
  } else {
    expect(host.textContent).not.toContain('Try again');
  }
});

it('asks for account verification before words and applies the primary link directive', async () => {
  const { fixture, host, check, verify } = await setup({ verificationError: reauthentication() });

  const action = fixture.debugElement.query(By.directive(LinkButton));
  const link = action.nativeElement as HTMLAnchorElement;

  expect(action.injector.get(LinkButton).variant()).toBe('primary');
  expect(link.classList.contains('inline-flex')).toBe(true);
  expect(link.textContent?.trim()).toBe('Continue');
  expect(host.querySelector('h1')?.textContent?.trim()).toBe('Confirm it’s you');
  expect(verify).toHaveBeenCalledOnce();
  expect(check).not.toHaveBeenCalled();

  const returnTo = new URL(link.getAttribute('href')!, 'https://local.test').searchParams.get('returnTo')!;
  const pairing = new URL(returnTo, 'https://local.test');

  expect(pairing.hash).toBe('');
  expect(Object.fromEntries(pairing.searchParams)).toMatchObject({ ...address, kind: 'family', reset: 'pin' });
  expect(returnTo).not.toContain(words);
  expect(host.querySelector('textarea')).toBeNull();
});

it('clears submitted words and prompts for verification if freshness expires mid-flow', async () => {
  const { host, submit, check } = await setup();

  check.mockRejectedValueOnce(reauthentication());

  await submit();

  expect(host.querySelector('h1')?.textContent?.trim()).toBe('Confirm it’s you');
  expect(host.querySelector('textarea')).toBeNull();
  expect(check).toHaveBeenCalledOnce();
});

it('retries an unavailable authentication check before collecting words', async () => {
  const { host, check, verify, click } = await setup({ verificationError: new HttpErrorResponse({ status: 0 }) });

  expect(host.textContent).toContain('Check your internet connection and try again.');
  expect(host.querySelector('textarea')).toBeNull();

  await click('Try again');

  expect(verify).toHaveBeenCalledTimes(2);
  expect(host.querySelector('textarea')?.value).toBe('');
  expect(check).not.toHaveBeenCalled();
});

function blocked(digest: string) {
  return {
    status: 'blocked',
    reason: 'device-draft',
    draftConsent: { discardDeviceDraft: digest },
    pendingGenerations: [],
  } as const;
}

it('asks again when the draft changes and cancels before any PIN commit', async () => {
  const { host, submit, click, navigate, check, openVault } = await setup();
  const first = blocked('first-draft');
  const second = blocked('changed-draft');

  check.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

  await submit();

  expect(host.querySelector('h1')?.textContent).toContain('You have an unsynced change');

  await click('Continue');

  expect(check).toHaveBeenLastCalledWith(target, words, expect.any(AbortSignal), first.draftConsent);
  expect(host.querySelector('h1')?.textContent).toContain('You have an unsynced change');

  await click('Cancel');

  expect(navigate).toHaveBeenCalledWith(['/household'], { queryParams: address, replaceUrl: false });
  expect(openVault).not.toHaveBeenCalled();
});

it('recognizes the current PIN and unlocks with it on request', async () => {
  const { host, submit, typePin, click, navigate, check, openVault } = await setup();
  const commit = vi.fn().mockResolvedValue({ status: 'current-pin' });

  check.mockResolvedValueOnce({ status: 'ready', pendingGenerations: [], commit, cancel: vi.fn() });

  await submit();

  await typePin('372658', '372659');

  expect(host.textContent).toContain('enter the same PIN twice');
  expect(commit).not.toHaveBeenCalled();

  await typePin('372658');

  expect(host.querySelector('h1')?.textContent).toContain('That’s already your PIN.');
  expect(openVault).not.toHaveBeenCalled();

  await click('Unlock with PIN');

  expect(openVault).toHaveBeenCalledWith(target, 'pin-argon2id', expect.any(AbortSignal), expect.any(Uint8Array));
  expect(navigate).toHaveBeenCalledWith(['/household'], { queryParams: address, replaceUrl: false });
});

it('offers an existing passkey before the words, and clears the form on pagehide', async () => {
  const { host, render } = await setup({ passkey: true });

  expect(host.querySelector('button')?.textContent?.trim()).toBe('Use a passkey');

  host.querySelector('textarea')!.value = words;
  window.dispatchEvent(new PageTransitionEvent('pagehide'));

  expect(host.querySelector('textarea')).toBeNull();
  window.dispatchEvent(new PageTransitionEvent('pageshow'));

  await render();

  expect(host.querySelector('textarea')?.value).toBe('');
});

it('opens with a new PIN and clears the bytes without showing the words during navigation', async () => {
  const { host, submit, typePin, check, openVault, navigate, routeEvents, render } = await setup();
  const navigation = deferred<boolean>();
  const started = deferred<void>();
  const cancel = vi.fn();
  const commit = vi.fn().mockResolvedValue({ status: 'committed', passkeyRemoved: false });
  let passedPin: Uint8Array | undefined;

  check.mockResolvedValueOnce({ status: 'ready', pendingGenerations: [], commit, cancel });
  openVault.mockImplementationOnce(async (_target, _method, _signal, pin) => {
    passedPin = pin;

    expect(new TextDecoder().decode(pin)).toBe('372658');
  });

  navigate.mockImplementationOnce(() => {
    routeEvents.next(new NavigationStart(1, '/household'));
    started.resolve();

    return navigation.promise;
  });

  await submit();

  await typePin('372658');

  await started.promise;

  await render();

  expect(passedPin).toEqual(new Uint8Array(6));
  expect(host.querySelector('textarea, h1')).toBeNull();
  expect(cancel).toHaveBeenCalledOnce();
  expect(navigate).toHaveBeenCalledWith(
    ['/household'],
    expect.objectContaining({ queryParams: address, replaceUrl: true }),
  );

  navigation.resolve(true);
});

it('removes the form while cancelling and rechecks verification only if navigation fails', async () => {
  const { host, click, verify, navigate, routeEvents, render } = await setup();
  const navigation = deferred<boolean>();
  const field = host.querySelector('textarea')!;

  field.value = words;
  navigate.mockImplementationOnce(() => {
    routeEvents.next(new NavigationStart(1, '/household'));

    return navigation.promise;
  });

  await click('Cancel');

  expect(field.value).toBe('');
  expect(host.querySelector('textarea, h1')).toBeNull();
  expect(verify).toHaveBeenCalledOnce();

  routeEvents.next(new NavigationCancel(1, '/household', ''));
  navigation.resolve(false);

  await render();

  expect(verify).toHaveBeenCalledTimes(2);
  expect(host.querySelector('textarea')?.value).toBe('');
});

it('cancels prepared recovery when the account changes', async () => {
  const { host, submit, check, controller, render } = await setup();
  const cancel = vi.fn();

  check.mockResolvedValueOnce({ status: 'ready', pendingGenerations: [], commit: vi.fn(), cancel });

  await submit();

  expect(host.querySelector('#pin-reset-new')).not.toBeNull();
  controller.abort();

  await render();

  expect(cancel).toHaveBeenCalledOnce();
  expect(host.querySelector('#pin-reset-new')).toBeNull();
  expect(host.querySelector('textarea')?.value).toBe('');
});

it.each(['deadline', 'pagehide', 'session', 'different account'] as const)(
  'clears the opening PIN after %s and shows completion only to the same account',
  async (interrupt) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    try {
      const { host, submit, typePin, check, openVault, navigate, controller, cancellation, user, render } =
        await setup();
      const opening = deferred<void>();
      const started = deferred<void>();
      let pinBytes: Uint8Array | undefined;
      let openingSignal: AbortSignal | undefined;
      const commit = vi.fn().mockResolvedValue({ status: 'committed', passkeyRemoved: true });

      check.mockResolvedValueOnce({ status: 'ready', pendingGenerations: [], commit, cancel: vi.fn() });
      openVault.mockImplementationOnce((_target, _method, abortSignal, pin) => {
        openingSignal = abortSignal;
        pinBytes = pin;
        started.resolve();

        return opening.promise;
      });

      await submit();

      await typePin('372658');

      await started.promise;

      await render();

      expect(host.querySelector('h1')?.textContent).toContain('Create a new PIN');
      expect(host.querySelector('app-loading-status [role="status"]')?.textContent?.trim()).toBe('');
      expect(new TextDecoder().decode(pinBytes)).toBe('372658');
      expect([...commit.mock.calls[0][0]]).toEqual([0, 0, 0, 0, 0, 0]);

      if (interrupt === 'deadline') {
        vi.advanceTimersByTime(300_001);
      } else if (interrupt === 'pagehide') {
        window.dispatchEvent(new PageTransitionEvent('pagehide'));
        expect(host.querySelector('h1')).toBeNull();
        window.dispatchEvent(new PageTransitionEvent('pageshow'));
      } else {
        cancellation.set(new AbortController().signal);
        controller.abort();

        if (interrupt === 'different account') {
          user.set({ id: 'other-owner' });
        }
      }

      await render();

      expect(openingSignal?.aborted).toBe(true);
      expect(pinBytes).toEqual(new Uint8Array(6));
      expect(host.textContent).not.toContain('Time ran out.');

      if (interrupt === 'different account') {
        expect(host.textContent).not.toContain('Your new PIN is ready.');
        expect(host.textContent).not.toContain('Use your new PIN');
        expect(host.querySelector('textarea')?.value).toBe('');
      } else {
        expect(host.textContent).toContain('Your new PIN is ready.');
        expect(host.textContent).toContain('Use your new PIN to unlock this vault.');
        expect(host.querySelector('textarea')).toBeNull();
      }

      opening.resolve();

      await render();

      expect(navigate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  },
);

it('shows retirement actions only when a person must act', async () => {
  const retirement = signal<PinRetirementDeferral | null>({ reason: 'retry' });
  const finishPinRetirement = vi.fn().mockResolvedValue(undefined);
  const lock = vi.fn();

  TestBed.configureTestingModule({
    providers: [
      {
        provide: VaultWorkspace,
        useValue: { privateResource: { pinRetirement: retirement }, busy: () => false, finishPinRetirement, lock },
      },
    ],
  });

  const fixture = TestBed.createComponent(PinRetirement);
  const host: HTMLElement = fixture.nativeElement;

  fixture.detectChanges();

  expect(host.querySelector('button')).toBeNull();
  retirement.set({ reason: 'history-limit' });
  fixture.detectChanges();
  expect(host.querySelector('button')).toBeNull();

  retirement.set({ reason: 'primary-required' });
  fixture.detectChanges();
  expect(host.textContent).toContain('Unlock with your new PIN');
  host.querySelector('button')?.click();
  expect(lock).toHaveBeenCalledOnce();

  const consent = { deviceId: 'previous-device', discardDeviceDraft: 'new-draft' };

  retirement.set({ reason: 'draft-consent-required', consent });
  fixture.detectChanges();
  host.querySelector('button')?.click();

  await fixture.whenStable();

  expect(finishPinRetirement).toHaveBeenCalledWith(consent);
});

it('loads the pending edit for review on request', async () => {
  const reviewPinRecoveryWrite = vi.fn().mockResolvedValue({
    operationId: 'older-write',
    edits: [{ objectId: 'selected-object', text: 'Synthetic local edit' }],
  });

  TestBed.configureTestingModule({
    providers: [
      {
        provide: VaultWorkspace,
        useValue: { target: () => target, privateResource: { reviewPinRecoveryWrite } },
      },
    ],
  });

  const fixture = TestBed.createComponent(PinRecoveryReview);
  const host: HTMLElement = fixture.nativeElement;

  fixture.detectChanges();

  expect(reviewPinRecoveryWrite).not.toHaveBeenCalled();
  host.querySelector('button')?.click();

  await fixture.whenStable();

  fixture.detectChanges();

  expect(reviewPinRecoveryWrite).toHaveBeenCalledWith(target);
  expect(host.querySelector('pre')?.textContent).toBe('Synthetic local edit');

  host.querySelector('button')?.click();
  fixture.detectChanges();

  expect(host.querySelector('pre')).toBeNull();
});

it('clears expired words and allows another attempt after the idle deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

  try {
    const { host, render, submit, check } = await setup();
    const textarea = host.querySelector('textarea')!;

    textarea.value = words;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));

    vi.advanceTimersByTime(300_001);

    await render();

    expect(textarea.value).toBe('');
    expect(host.textContent).toContain('Time ran out.');

    check.mockResolvedValueOnce({ status: 'ready', pendingGenerations: [], commit: vi.fn(), cancel: vi.fn() });

    await submit();

    expect(check).toHaveBeenCalledOnce();
    expect(host.querySelector('#pin-reset-new')).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['short', 'long', 'failure'] as const)(
  'handles %s automatic opening after changing the PIN',
  async (outcome) => {
    const { fixture, host, submit, typePin, check, openVault, navigate, render } = await setup();
    const checkPending = deferred<Awaited<ReturnType<VaultPinResetAccess['check']>>>();
    const savePending = deferred<{ status: 'committed'; passkeyRemoved: boolean }>();
    const openPending = deferred<void>();
    const started = deferred<void>();

    check.mockReturnValueOnce(checkPending.promise);
    openVault.mockImplementationOnce(() => {
      started.resolve();

      return openPending.promise;
    });

    await submit();

    expect(host.querySelector('h1')?.textContent).toContain('Checking your words');

    checkPending.resolve({
      status: 'ready',
      pendingGenerations: [],
      commit: vi.fn().mockReturnValue(savePending.promise),
      cancel: vi.fn(),
    });

    await render();

    await typePin('372658');

    expect(host.querySelector('h1')?.textContent).toContain('Saving your new PIN');

    document.documentElement.style.setProperty('--ui-loading-delay-ms', '2200');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

    try {
      savePending.resolve({ status: 'committed', passkeyRemoved: true });

      await started.promise;

      fixture.detectChanges();

      expect(host.querySelector('h1')?.textContent).toContain('Create a new PIN');
      vi.advanceTimersByTime(outcome === 'long' ? 2199 : 100);
      fixture.detectChanges();
      const progress = host.querySelector('app-loading-status [role="status"]');

      expect(progress?.textContent?.trim()).toBe('');

      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect(progress?.textContent?.trim()).toBe(outcome === 'long' ? 'Opening your vault' : '');

      const failed = outcome === 'failure';
      const finish = failed ? () => openPending.reject(new VaultError('unavailable')) : openPending.resolve;

      finish();

      await vi.advanceTimersByTimeAsync(0);

      fixture.detectChanges();

      expect(host.querySelector('app-loading-status, input[type=password]')).toBeNull();

      expect(navigate).toHaveBeenCalledTimes(failed ? 0 : 1);
      expect(host.textContent?.includes('Use your new PIN to unlock this vault.')).toBe(failed);
    } finally {
      vi.useRealTimers();
      document.documentElement.style.removeProperty('--ui-loading-delay-ms');
    }
  },
);
