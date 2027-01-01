import { HttpErrorResponse } from '@angular/common/http';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { vaultPolicy, legacyVaultProduct, VaultError, type WrappingContext } from '@visomi-stack/shared-db';
import { Session } from '@nive/web-angular/auth/session/session';

import { DatabaseHttp } from '../shared/db/http';
import { VaultUnlock } from '../vault/unlock/vault-unlock';
import { VaultShell } from '../vault/vault-shell';
import { VaultNavigation } from '../vault/vault-navigation';

import { vaultAddress, vaultLocalKey, type VaultTarget } from './vault-contracts';
import { VaultResource } from './vault-resource';
import { VaultProfile } from './vault-profile';
import { VaultWorkspaces } from './vault-workspaces';
import { VaultWorkspace } from './vault-workspace';

@Component({ selector: 'app-test-vault-content', template: '' })
class TestVaultContent {}

it.each([
  { device: 'rotating', outcome: 'validated' },
  { device: 'surviving', outcome: 'rate-limited' },
  { device: 'recovered', outcome: 'invalid' },
  { device: 'locked', outcome: 'wrong PIN' },
])('reloads the generation-two $device vault with policy $outcome', async ({ outcome }) => {
  const target = {
    product: 'synthetic-example' as const,
    tenantId: crypto.randomUUID(),
    scopeId: crypto.randomUUID(),
    objectId: crypto.randomUUID(),
  };
  const binding: WrappingContext = {
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: document.location.origin,
    method: 'pin-argon2id',
    methodId: 'A'.repeat(43),
    key: { ...vaultLocalKey(target), generation: 2 },
  };
  const ready = signal(false);
  const unlock = vi.fn(async (_target: VaultTarget, _rpId: string, _initialize: boolean, pin: Uint8Array) => {
    expect(new TextDecoder().decode(pin)).toBe('012345');
    ready.set(true);
  });
  let acceptPolicy!: (profile: unknown) => void;
  let rejectPolicy!: (error: HttpErrorResponse) => void;
  const policy = new Promise<unknown>((resolve, reject) => {
    acceptPolicy = resolve;
    rejectPolicy = reject;
  });
  const request = vi.fn(() => policy);
  const synchronize = vi.fn();
  const enrollWithMethod = vi.fn();
  const locallyEnrolled = () => Promise.resolve({ binding, phase: 'enrolled' });
  const cancellation = new AbortController();

  TestBed.configureTestingModule({
    providers: [
      provideRouter([
        {
          path: '',
          component: VaultShell,
          data: { backedSample: true },
          children: [
            { path: 'vault', component: TestVaultContent },
            { path: 'vault/unlock', component: VaultUnlock, data: { vaultUnlock: true } },
          ],
        },
      ]),
      {
        provide: Session,
        useValue: {
          user: () => ({ id: binding.ownerId }),
          full: () => true,
          operationVersion: () => 0,
          cancellation: () => cancellation.signal,
        },
      },
    ],
  }).overrideComponent(VaultShell, {
    set: {
      providers: [
        VaultWorkspace,
        VaultProfile,
        VaultNavigation,
        { provide: DatabaseHttp, useValue: { vault: request } },
        {
          provide: VaultWorkspaces,
          useValue: {
            resolveTarget: async () => target,
            deleting: signal(null),
            loadFailure: signal(null),
            page: signal(null),
            reset: vi.fn(),
            verifiedEnrollment: locallyEnrolled,
            enrollment: locallyEnrolled,
          },
        },
        {
          provide: VaultResource,
          useValue: {
            recovery: { pin: signal('') },
            ready,
            vault: {
              ready,
              release: () => ready.set(false),
              localLatestBinding: async () => binding,
              localAlternate: async () => undefined,
              recheckWaiting: vi.fn(),
              hasWaitingPin: () => false,
              cancellation: () => cancellation.signal,
              prepareWaitingPin: vi.fn(),
            },
            pending: () => false,
            draftAuthorizationLost: () => false,
            membership: () => null,
            conflict: () => null,
            synchronized: () => false,
            verifiedCursor: () => null,
            writerReadOnly: () => true,
            close: vi.fn(),
            resume: vi.fn(),
            unlock,
            synchronize,
            enrollWithMethod,
          },
        },
      ],
    },
  });

  const harness = await RouterTestingHarness.create();
  const query = `?${new URLSearchParams(vaultAddress(target))}`;
  const router = TestBed.inject(Router);

  await harness.navigateByUrl(`/vault${query}`, VaultShell);

  const workspace = harness.routeDebugElement!.injector.get(VaultWorkspace);
  const input = () => harness.routeNativeElement?.querySelector<HTMLInputElement>('input');

  await vi.waitFor(() => expect(input()?.disabled).toBe(false));

  expect(router.url).toBe(`/vault/unlock${query}`);
  expect(request).toHaveBeenCalledExactlyOnceWith('/policy', undefined, expect.any(AbortSignal));
  expect(workspace.available()).toBe(false);

  if (outcome === 'rate-limited') {
    rejectPolicy(new HttpErrorResponse({ status: 429 }));

    await harness.fixture.whenStable();

    expect(input()?.disabled).toBe(false);
  } else if (outcome === 'wrong PIN') {
    unlock.mockRejectedValueOnce(new VaultError('pin-retry'));
    workspace.pinDraft.set('999999');

    await workspace.unlockWithPin();

    harness.fixture.detectChanges();

    const error = harness.routeNativeElement?.querySelector('#vault-pin-error');

    expect(error?.textContent).toContain('This PIN didn’t unlock your vault.');
    expect(input()?.getAttribute('aria-describedby')).toContain('vault-pin-error');
    expect(input()?.getAttribute('aria-invalid')).toBe('true');
    expect(router.url).toBe(`/vault/unlock${query}`);
    acceptPolicy({ policy: vaultPolicy(legacyVaultProduct), origin: 'https://invalid.example' });

    return;
  }

  workspace.pinDraft.set('012345');

  await workspace.unlockWithPin();

  await vi.waitFor(() => expect(router.url).toBe(`/vault${query}`));

  expect(unlock).toHaveBeenCalledExactlyOnceWith(target, '', false, expect.objectContaining({ byteLength: 6 }), {
    mode: 'local',
    method: 'pin-argon2id',
  });

  expect(workspace.vaultReady()).toBe(true);
  expect(workspace.canPair()).toBe(false);
  expect(workspace.canWriteObject()).toBe(false);
  expect(synchronize).not.toHaveBeenCalled();

  await workspace.enrollRecovery();

  expect(enrollWithMethod).not.toHaveBeenCalled();

  if (outcome !== 'rate-limited') {
    acceptPolicy({
      policy: vaultPolicy(legacyVaultProduct),
      origin: outcome === 'validated' ? document.location.origin : 'https://invalid.example',
      rpId: document.location.hostname,
      objectBackups: true,
    });

    await harness.fixture.whenStable();

    if (outcome === 'validated') {
      await vi.waitFor(() => expect(synchronize).toHaveBeenCalledExactlyOnceWith(target, false));

      expect(workspace.canPair()).toBe(true);
    } else {
      expect(workspace.available()).toBe(false);
      expect(synchronize).not.toHaveBeenCalled();
    }
  }

  expect(request).toHaveBeenCalledOnce();
});

it('returns from a direct unlock to the requested Personal fragment', async () => {
  const ready = signal(false);
  const workspace = {
    busy: () => false,
    bindingLoaded: () => true,
    enrolled: () => true,
    hasBinding: () => true,
    vaultReady: ready,
    target: () => undefined,
    workspaces: () => null,
    canUnlockPin: () => true,
  };

  TestBed.configureTestingModule({
    providers: [
      provideRouter([
        {
          path: 'vault',
          component: VaultShell,
          children: [{ path: 'unlock', component: TestVaultContent, data: { vaultUnlock: true } }],
        },
        { path: 'personal', component: TestVaultContent },
      ]),
    ],
  }).overrideComponent(VaultShell, {
    set: {
      providers: [
        { provide: VaultWorkspace, useValue: workspace },
        { provide: VaultNavigation, useValue: {} },
      ],
    },
  });

  const harness = await RouterTestingHarness.create('/vault/unlock?returnTo=%2Fpersonal%23personal-movements');
  const router = TestBed.inject(Router);

  expect(router.url).toBe('/vault/unlock?returnTo=%2Fpersonal%23personal-movements');
  ready.set(true);
  harness.detectChanges();

  await vi.waitFor(() => expect(router.url).toBe('/personal#personal-movements'));
});
