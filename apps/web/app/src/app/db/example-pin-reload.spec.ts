import { HttpErrorResponse } from '@angular/common/http';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { syntheticHybridPolicy, type WrappingContext } from '@visomi-stack/shared-db';

import { Session } from '../auth/session/session';
import { DatabaseHttp } from '../shared/db/http';
import { VaultUnlock } from '../vault/unlock/vault-unlock';

import { exampleLocalKey, type ExampleTarget } from './example-contracts';
import { ExamplePrivateResource } from './example-private-resource';
import { ExampleVaultProfile } from './example-vault-profile';
import { ExampleVaultWorkspaces } from './example-vault-workspaces';
import { ExampleWorkspace } from './example-workspace';
import { VaultExample } from './example/vault/vault-example';
import { VaultExampleNavigation } from './example/vault/vault-example-navigation';

@Component({ selector: 'app-test-vault-content', template: '' })
class TestVaultContent {}

it.each([
  { device: 'rotating', outcome: 'validated' },
  { device: 'surviving', outcome: 'rate-limited' },
  { device: 'recovered', outcome: 'invalid' },
])('reloads the generation-two $device vault with policy $outcome', async ({ outcome }) => {
  const target = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID(), objectId: crypto.randomUUID() };
  const binding: WrappingContext = {
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: document.location.origin,
    method: 'pin-argon2id',
    methodId: 'A'.repeat(43),
    key: { ...exampleLocalKey(target), generation: 2 },
  };
  const ready = signal(false);
  const unlock = vi.fn(async (_target: ExampleTarget, _rpId: string, _initialize: boolean, pin: Uint8Array) => {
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
          component: VaultExample,
          data: { backedSample: true },
          children: [
            { path: 'db-example/vault', component: TestVaultContent },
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
  }).overrideComponent(VaultExample, {
    set: {
      providers: [
        ExampleWorkspace,
        ExampleVaultProfile,
        VaultExampleNavigation,
        { provide: DatabaseHttp, useValue: { vault: request } },
        {
          provide: ExampleVaultWorkspaces,
          useValue: {
            deleting: signal(null),
            reset: vi.fn(),
            verifiedEnrollment: locallyEnrolled,
            enrollment: locallyEnrolled,
          },
        },
        {
          provide: ExamplePrivateResource,
          useValue: {
            recovery: { pin: signal('') },
            ready,
            vault: {
              ready,
              release: () => ready.set(false),
              localLatestBinding: async () => binding,
              localAlternate: async () => undefined,
            },
            pending: () => false,
            membership: () => null,
            conflict: () => null,
            synchronized: () => false,
            verifiedCursor: () => null,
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
  const query = `?${new URLSearchParams(target)}`;
  const router = TestBed.inject(Router);

  await harness.navigateByUrl(`/db-example/vault${query}`, VaultExample);

  const workspace = harness.routeDebugElement!.injector.get(ExampleWorkspace);
  const input = () => harness.routeNativeElement?.querySelector<HTMLInputElement>('input');

  await vi.waitFor(() => expect(input()?.disabled).toBe(false));

  expect(router.url).toBe(`/vault/unlock${query}`);
  expect(request).toHaveBeenCalledExactlyOnceWith('/policy', undefined, expect.any(AbortSignal));
  expect(workspace.available()).toBe(false);

  if (outcome === 'rate-limited') {
    rejectPolicy(new HttpErrorResponse({ status: 429 }));

    await harness.fixture.whenStable();

    expect(input()?.disabled).toBe(false);
  }

  workspace.pinDraft.set('012345');

  await workspace.unlockWithPin();

  await vi.waitFor(() => expect(router.url).toBe(`/db-example/vault${query}`));

  expect(unlock).toHaveBeenCalledExactlyOnceWith(target, '', false, expect.objectContaining({ byteLength: 6 }), {
    mode: 'local',
    method: 'pin-argon2id',
  });

  expect(workspace.vaultReady()).toBe(true);
  expect(workspace.canPair()).toBe(false);
  expect(workspace.editorReadOnly()).toBe(true);
  expect(synchronize).not.toHaveBeenCalled();

  await workspace.enrollRecovery();

  expect(enrollWithMethod).not.toHaveBeenCalled();

  if (outcome !== 'rate-limited') {
    acceptPolicy({
      policy: syntheticHybridPolicy,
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
