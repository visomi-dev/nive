import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { Action } from '@nive/web-angular/auth/shared/action';

import { VaultSession } from '../../shared/vault/vault-session';

import { VaultReturnScreen } from './vault-return-screen';

afterEach(() => vi.restoreAllMocks());

async function screen({
  visible = true,
  passkey = true,
  pin = false,
  binding = true,
  household = false,
  locksSinceEntry = 0,
} = {}) {
  let visibility: DocumentVisibilityState = visible ? 'visible' : 'hidden';

  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);

  const lockVersion = signal(locksSinceEntry);
  const workspace = {
    household,
    awaitingHouseholdVerification: signal(false),
    enrolled: signal(true),
    bindingLoaded: signal(false),
    hasBinding: signal(binding),
    available: signal(true),
    busy: signal(false),
    vaultReady: signal(false),
    showPrf: signal(passkey),
    showPin: signal(pin),
    missingPasskey: signal(false),
    recoveryWordsAvailable: signal<boolean | undefined>(undefined),
    pinDraft: signal(''),
    returnUnlockNotice: signal(''),
    unlockPauseMessage: signal(''),
    unlockPaused: signal(false),
    waitingForLimit: signal(false),
    canUnlockPasskey: () => workspace.showPrf() && workspace.available(),
    pinUnlockError: signal(''),
    canUnlockPin: () => true,
    pinUnlockBusy: signal(false),
    canUseWaitingPin: signal(false),
    canPair: signal(true),
    pairingParams: () => ({
      tenantId: 'synthetic',
      scopeId: 'synthetic',
      objectId: 'synthetic',
      sample: 'vault-backup',
    }),
    clearPinUnlockError: vi.fn(),
    unlockWithPin: vi.fn(async () => undefined),
    unlockWaitingPin: vi.fn(async (_request: AbortSignal) => undefined),
    unlock: vi.fn(async (_initialize: boolean, _quiet: boolean, _signal: AbortSignal): Promise<void> => undefined),
  };

  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: 'other', component: VaultReturnScreen }]),
      { provide: VaultSession, useValue: { explicitLockVersion: lockVersion } },
      { provide: Action, useValue: { busy: () => false, pending: () => null, error: () => '', notice: () => '' } },
    ],
  });
  const fixture = TestBed.createComponent(VaultReturnScreen);

  fixture.componentRef.setInput('workspace', workspace);
  fixture.componentRef.setInput('entryLockVersion', 0);
  const root: HTMLElement = fixture.nativeElement;
  const render = async () => {
    fixture.detectChanges();

    await fixture.whenStable();
  };
  const setVisibility = async (state: DocumentVisibilityState) => {
    visibility = state;
    document.dispatchEvent(new Event('visibilitychange'));

    await render();
  };

  await render();

  return { fixture, workspace, root, render, setVisibility, lockVersion };
}

function button(root: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find((control) => control.textContent?.trim() === label);
}

it('tries a late waiting PIN without disturbing the visible PIN draft or focus', async () => {
  const { workspace, root, render } = await screen({ passkey: false, pin: true });

  workspace.bindingLoaded.set(true);
  workspace.pinDraft.set('12');

  await render();

  const pin = root.querySelector<HTMLInputElement>('input')!;

  pin.focus();
  workspace.unlockWaitingPin.mockImplementationOnce(async () => {
    workspace.busy.set(true);
    workspace.canUseWaitingPin.set(false);
  });

  workspace.canUseWaitingPin.set(true);

  await render();

  expect(workspace.unlockWaitingPin).toHaveBeenCalledOnce();
  expect(root.querySelector('input')).toBe(pin);
  expect(pin.disabled).toBe(false);
  expect(pin.value).toBe('12');
  expect(document.activeElement).toBe(pin);
});

it('waits for the binding and tries once per visible return, without looping after a cancellation', async () => {
  const { workspace, root, render, setVisibility } = await screen({ visible: false });

  workspace.bindingLoaded.set(true);

  await render();

  expect(workspace.unlock).not.toHaveBeenCalled();

  await setVisibility('visible');

  expect(workspace.unlock).toHaveBeenCalledExactlyOnceWith(false, true, expect.any(AbortSignal));
  expect([...root.querySelectorAll('button')].map((control) => control.textContent?.trim())).toEqual(['Unlock']);
  expect(root.querySelector('[role="status"]')).toBeNull();

  await setVisibility('visible');

  await render();

  expect(workspace.unlock).toHaveBeenCalledOnce();

  await setVisibility('hidden');

  await setVisibility('visible');

  expect(workspace.unlock).toHaveBeenCalledTimes(2);
});

it('stays locked when it first appears after an explicit lock', async () => {
  const { workspace, root, render } = await screen({ locksSinceEntry: 1 });

  workspace.bindingLoaded.set(true);

  await render();

  expect(workspace.unlock).not.toHaveBeenCalled();

  button(root, 'Unlock')?.click();

  await render();

  expect(workspace.unlock).toHaveBeenCalledExactlyOnceWith(false, false, expect.any(AbortSignal));
});

it('waits for directory policy and does not prompt after an explicit lock until return', async () => {
  const { workspace, render, setVisibility, lockVersion } = await screen();

  workspace.available.set(false);
  workspace.bindingLoaded.set(true);

  await render();

  expect(workspace.unlock).not.toHaveBeenCalled();

  lockVersion.update((value) => value + 1);
  workspace.available.set(true);

  await render();

  expect(workspace.unlock).not.toHaveBeenCalled();

  await setVisibility('hidden');

  await setVisibility('visible');

  expect(workspace.unlock).toHaveBeenCalledOnce();
});

it('aborts automatic unlock before starting a button request and aborts on exit', async () => {
  const { fixture, workspace, root, render } = await screen();

  workspace.unlock.mockImplementationOnce(async (_initialize, _quiet, request) => {
    await new Promise<void>((resolve) => request.addEventListener('abort', () => resolve(), { once: true }));
  });

  workspace.bindingLoaded.set(true);

  await render();

  const automatic = workspace.unlock.mock.calls[0][2];

  root.querySelector('button')?.click();

  await render();

  expect(automatic.aborted).toBe(true);
  expect(workspace.unlock.mock.calls.map(([, quiet]) => quiet)).toEqual([true, false]);

  fixture.destroy();
});

it('starts with PIN when it is the only method and submits the complete value', async () => {
  const { workspace, root, render } = await screen({ passkey: false, pin: true });

  workspace.bindingLoaded.set(true);

  await render();

  expect(workspace.unlock).not.toHaveBeenCalled();
  expect(root.querySelector('a')?.textContent?.trim()).toBe('I forgot my PIN');
  const input = root.querySelector('input')!;

  input.value = '01234';
  input.dispatchEvent(new Event('input'));

  await render();

  expect(workspace.unlockWithPin).not.toHaveBeenCalled();

  input.value = '012345';
  input.dispatchEvent(new Event('input'));

  await render();

  expect(workspace.pinDraft()).toBe('012345');
  expect(workspace.unlockWithPin).toHaveBeenCalledExactlyOnceWith(false, true);
});

it('offers PIN as the only alternative to passkey and shows the PIN field on selection', async () => {
  const { workspace, root, render } = await screen({ pin: true });

  workspace.bindingLoaded.set(true);

  await render();

  expect(workspace.unlock).toHaveBeenCalledOnce();
  expect(root.querySelector('input')).toBeNull();
  expect(root.querySelectorAll('a')).toHaveLength(0);
  const alternative = button(root, 'Use my PIN');

  expect(button(root, "Can't get in?")).toBeUndefined();
  expect(alternative).toBeDefined();
  alternative?.click();

  await render();

  expect(root.querySelector('input')).not.toBeNull();
  expect(root.querySelector('a')?.textContent?.trim()).toBe('I forgot my PIN');
});

it('sends an enrolled browser without a local binding to the existing recovery and linking routes', async () => {
  const { workspace, root, render } = await screen({ binding: false });

  workspace.bindingLoaded.set(true);

  await render();

  expect(workspace.unlock).not.toHaveBeenCalled();
  const [words, link] = root.querySelectorAll('a');

  expect(words.textContent?.trim()).toBe('Use your 12 words');
  expect(words.hash).toBe('#12-words');
  expect(link.textContent?.trim()).toBe('Connect with another device');
  expect(link.pathname).toBe('/vault/pairing');
});

it('offers words or linking after email recovery even with an older local binding', async () => {
  const { workspace, root, render } = await screen({ pin: true });

  await TestBed.inject(Router).navigateByUrl('/other', { info: 'passkey-recovery' });

  workspace.bindingLoaded.set(true);

  await render();

  expect(workspace.unlock).not.toHaveBeenCalled();
  expect(root.querySelector('input')).toBeNull();
  expect([...root.querySelectorAll('a')].map((link) => link.textContent?.trim())).toEqual([
    'Use your 12 words',
    'Connect with another device',
  ]);
});

it('aborts an automatic passkey request when the screen is destroyed', async () => {
  const { fixture, workspace, render } = await screen();

  workspace.unlock.mockImplementationOnce(async (_initialize, _quiet, request) => {
    await new Promise<void>((resolve) => request.addEventListener('abort', () => resolve(), { once: true }));
  });

  workspace.bindingLoaded.set(true);

  await render();

  const request = workspace.unlock.mock.calls[0][2];

  fixture.destroy();

  expect(request.aborted).toBe(true);
});

it('keeps the unlock alive during Household verification and offers a manual retry after failure', async () => {
  const { workspace, root, render } = await screen({ household: true });
  let finishVerification!: () => void;
  const verification = new Promise<void>((resolve) => {
    finishVerification = resolve;
  });

  workspace.unlock.mockReturnValueOnce(verification);
  workspace.bindingLoaded.set(true);

  await render();

  const request = workspace.unlock.mock.calls[0][2];

  workspace.awaitingHouseholdVerification.set(true);

  await render();

  expect(root.querySelector('main')).toBeNull();
  expect(request.aborted).toBe(false);

  workspace.returnUnlockNotice.set('Synthetic membership verification failure');
  workspace.awaitingHouseholdVerification.set(false);
  finishVerification();

  await render();

  expect(workspace.unlock).toHaveBeenCalledOnce();
  expect(root.querySelector('[role="status"]')?.textContent?.trim()).toBe('Synthetic membership verification failure');
  expect(button(root, 'Unlock')?.disabled).toBe(false);
});

it.each(['pagehide', 'navigation'] as const)(
  'aborts the Household passkey request during verification on %s',
  async (exit) => {
    const { workspace, render } = await screen({ household: true });

    workspace.unlock.mockImplementationOnce(async (_initialize, _quiet, request) => {
      await new Promise<void>((resolve) => request.addEventListener('abort', () => resolve(), { once: true }));
    });

    workspace.bindingLoaded.set(true);

    await render();

    const request = workspace.unlock.mock.calls[0][2];

    workspace.awaitingHouseholdVerification.set(true);

    await render();

    expect(request.aborted).toBe(false);

    if (exit === 'pagehide') {
      window.dispatchEvent(new Event('pagehide'));
    } else {
      await TestBed.inject(Router).navigateByUrl('/other');
    }

    expect(request.aborted).toBe(true);
  },
);

it.each(['', 'Your passkey could not open the vault.'])(
  'offers recovery after a completed manual request (notice: %j)',
  async (notice) => {
    const { fixture, workspace, root, render } = await screen();
    const signOut = vi.fn();

    fixture.componentInstance.signOut.subscribe(signOut);
    workspace.bindingLoaded.set(true);

    await render();

    workspace.unlock.mockImplementationOnce(async () => {
      workspace.returnUnlockNotice.set(notice);
    });

    button(root, 'Unlock')?.click();

    await vi.waitFor(async () => {
      await render();

      expect(button(root, "Can't get in?")).toBeDefined();
    });

    expect(root.querySelector('[aria-live="polite"]')?.textContent?.trim()).toBe("Can't get in?");
    expect(root.querySelectorAll('a')).toHaveLength(0);
    button(root, "Can't get in?")?.click();

    await render();

    expect(document.activeElement).toBe(root.querySelector('h2'));
    expect([...root.querySelectorAll('a')].map((link) => link.textContent?.trim())).toEqual([
      'Use your 12 words',
      'Connect with another device',
    ]);

    const [words, connect] = root.querySelectorAll('a');

    expect(new URL(words.href).searchParams.get('reset')).toBe('pin');
    expect(connect.hash).toBe('#another-browser');
    expect([...root.querySelectorAll('button')].map((control) => control.textContent?.trim())).toEqual([
      'Back to unlock',
      'Sign out',
    ]);

    button(root, 'Sign out')?.click();

    expect(signOut).toHaveBeenCalledOnce();
    button(root, 'Back to unlock')?.click();

    await render();

    expect(document.activeElement).toBe(button(root, 'Unlock'));
    expect(button(root, "Can't get in?")).toBeDefined();
  },
);

it('omits words when the roster confirms no backup and offers sign-out in recovery', async () => {
  const { fixture, workspace, root, render } = await screen({ binding: false });
  const signOut = vi.fn();

  fixture.componentInstance.signOut.subscribe(signOut);
  workspace.recoveryWordsAvailable.set(false);
  workspace.bindingLoaded.set(true);

  await render();

  expect([...root.querySelectorAll('a')].map((link) => link.textContent?.trim())).toEqual([
    'Connect with another device',
  ]);

  button(root, 'Sign out')?.click();

  expect(signOut).toHaveBeenCalledOnce();
});

it('offers sign-out when a PIN reset is unavailable', async () => {
  const { workspace, root, render } = await screen({ passkey: false, pin: true });

  workspace.bindingLoaded.set(true);
  workspace.canPair.set(false);

  await render();

  expect(root.querySelector('input')).not.toBeNull();
  expect(root.querySelectorAll('a')).toHaveLength(0);
  expect(button(root, 'Sign out')).toBeDefined();
});

it('clears offered and revealed help after another visible return and after unlocking', async () => {
  const { workspace, root, render, setVisibility } = await screen();

  workspace.bindingLoaded.set(true);

  await render();

  button(root, 'Unlock')?.click();

  await vi.waitFor(async () => {
    await render();

    expect(button(root, "Can't get in?")).toBeDefined();
  });

  button(root, "Can't get in?")?.click();

  await render();

  expect(button(root, 'Sign out')).toBeDefined();

  await setVisibility('hidden');

  await setVisibility('visible');

  expect(button(root, "Can't get in?")).toBeUndefined();
  expect(button(root, 'Sign out')).toBeUndefined();
  button(root, 'Unlock')?.click();

  await vi.waitFor(async () => {
    await render();

    expect(button(root, "Can't get in?")).toBeDefined();
  });

  workspace.vaultReady.set(true);

  await render();

  workspace.vaultReady.set(false);

  await render();

  expect(button(root, 'Unlock')).toBeDefined();
  expect(button(root, "Can't get in?")).toBeUndefined();
});

it('does not offer help after visibility aborts a manual request', async () => {
  const { workspace, root, render, setVisibility } = await screen();

  workspace.bindingLoaded.set(true);

  await render();

  workspace.unlock.mockImplementationOnce(async (_initialize, _quiet, request) => {
    await new Promise<void>((resolve) => request.addEventListener('abort', () => resolve(), { once: true }));
  });

  button(root, 'Unlock')?.click();

  await render();

  await vi.waitFor(() => expect(workspace.unlock.mock.calls.at(-1)?.[1]).toBe(false));

  const manualRequest = workspace.unlock.mock.calls.at(-1)?.[2];

  await setVisibility('hidden');

  await setVisibility('visible');

  expect(manualRequest?.aborted).toBe(true);
  expect(button(root, "Can't get in?")).toBeUndefined();
});
