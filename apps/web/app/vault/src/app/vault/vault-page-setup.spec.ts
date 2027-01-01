import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { vaultPolicy, legacyVaultProduct } from '@visomi-stack/shared-db';
import { Session } from '@nive/web-angular/auth/session/session';

import { DatabaseHttp } from '../shared/db/http';
import { UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { VaultResource } from '../db/vault-resource';
import { VaultProfile } from '../db/vault-profile';
import { VaultWorkspaces } from '../db/vault-workspaces';
import { VaultWorkspace } from '../db/vault-workspace';

import { VaultPage } from './vault-page';
import { VaultNavigation } from './vault-navigation';

import { button as buttonStyles } from '@visomi-stack/web-frontend-ui';

afterEach(() => vi.unstubAllGlobals());

async function setup(fresh = false) {
  const recovery = {
    pin: signal(''),
    passphrase: signal(''),
    wordsSaved: signal(false),
    copyWords: vi.fn().mockResolvedValue(undefined),
    copyStatus: signal<'copied' | 'failed' | null>(null),
  };
  const target = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    objectId: '33333333-3333-4333-8333-333333333333',
  };
  const directory = signal<{ items: []; next: null } | null>(null);

  TestBed.configureTestingModule({
    providers: [
      provideRouter([
        {
          path: 'vault',
          component: VaultPage,
          data: { backedSample: true },
        },
      ]),
      {
        provide: Session,
        useValue: {
          user: () => ({ id: target.tenantId }),
          full: () => true,
          operationVersion: () => 0,
          cancellation: signal(new AbortController().signal),
        },
      },
      { provide: UnlockCapabilities, useValue: { prf: () => 'available' } },
      {
        provide: DatabaseHttp,
        useValue: {
          vault: async () => ({
            policy: vaultPolicy(legacyVaultProduct),
            origin: document.location.origin,
            rpId: document.location.hostname,
            objectBackups: true,
          }),
        },
      },
      {
        provide: VaultWorkspaces,
        useValue: {
          deleting: signal(null),
          loadFailure: signal(null),
          page: directory,
          load: async () => directory.set({ items: [], next: null }),
          resolveTarget: async () => ({ ...target, product: legacyVaultProduct }),
          reset: vi.fn(),
          verifiedEnrollment: async () => undefined,
          enrollment: async () => ({ phase: 'empty' }),
        },
      },
      {
        provide: VaultResource,
        useValue: {
          recovery,
          vault: { release: vi.fn(), localLatestBinding: async () => undefined },
          membership: () => null,
          ready: () => false,
          conflict: () => false,
          pending: () => false,
          draftAuthorizationLost: () => false,
          verifiedCursor: () => null,
          close: vi.fn(),
        },
      },
    ],
  }).overrideComponent(VaultPage, {
    add: { providers: [VaultWorkspace, VaultProfile, VaultNavigation] },
  });

  const harness = await RouterTestingHarness.create();
  const { workspace } = await harness.navigateByUrl(
    fresh ? '/vault?returnTo=%2Fpersonal' : `/vault?${new URLSearchParams(target)}`,
    VaultPage,
  );
  const host = harness.routeNativeElement!;

  await vi.waitFor(() =>
    expect((fresh ? directory() !== null : workspace.canInitialize()) && !workspace.busy()).toBe(true),
  );

  return { harness, host, recovery, workspace };
}

it('offers a single setup action before opening the vault ceremony', async () => {
  const { host } = await setup(true);
  const actions = [...host.querySelectorAll('button, a')];

  expect(actions.map((action) => action.textContent?.trim())).toEqual(['Set up my vault']);
  expect([...actions[0].classList]).toEqual(
    expect.arrayContaining(buttonStyles.classes({ variant: 'primary', size: 'md' }).split(' ')),
  );

  expect(host.textContent).toContain('Set up your space to save transactions.');
  expect(host.querySelector('details, app-vault-ceremony')).toBeNull();
});

it('switches vault setup methods and moves focus to the active control', async () => {
  const { harness, host, workspace } = await setup();
  const card = host.querySelector('[aria-labelledby="vault-setup-heading"]')!;
  const button = (label: string) =>
    [...card.querySelectorAll('button')].find((candidate) => candidate.textContent.trim() === label)!;
  const warning = () => card.querySelector('#vault-pin-warning');

  expect(card.textContent).not.toContain('Step 1 of 3');
  expect(card.querySelector('h2')?.textContent?.trim()).toBe('Choose how to unlock your vault');
  expect(card.querySelector('[appUI="card"]')).toBeNull();
  expect(warning()).toBeNull();

  const usePin = button('Use a PIN');

  usePin.focus();
  usePin.click();

  await harness.fixture.whenStable();

  expect(workspace.pinSetupSelected()).toBe(true);
  expect(host.ownerDocument.activeElement).toBe(card.querySelector('#vault-pin'));
  expect(card.querySelector('h2')?.textContent?.trim()).toBe('Set up a PIN');
  expect(warning()?.textContent?.trim().replaceAll(/\s+/g, ' ')).toContain('A PIN is easier to guess than a passkey.');

  expect(warning()?.querySelector('a')?.getAttribute('href')).toBe('/en/help/#vault-pin');

  expect(card.textContent).not.toContain('Go online to create a PIN.');
  expect(card.querySelector('form')?.getAttribute('aria-describedby')).toBe('vault-pin-warning');
  expect(card.querySelector('#vault-pin-confirm')).toBeTruthy();

  workspace.pinDraft.set('012345');
  workspace.pinConfirmation.set('012345');

  const usePasskey = button('Use a passkey instead');

  usePasskey.focus();
  usePasskey.click();

  await harness.fixture.whenStable();

  expect(workspace.pinSetupSelected()).toBe(false);
  expect(workspace.pinDraft()).toBe('');
  expect(workspace.pinConfirmation()).toBe('');
  expect(host.ownerDocument.activeElement).toBe(button('Use fingerprint or face'));
  expect(warning()).toBeNull();
  expect(card.querySelector('form')).toBeNull();
});

it('shows 12 numbered words and requires an acknowledgement independent of copying', async () => {
  const { harness, host, recovery } = await setup();

  recovery.passphrase.set('one two three four five six seven eight nine ten eleven twelve');
  harness.detectChanges();

  const step = host.querySelector('[aria-labelledby="vault-recovery-heading"]')!;
  const copy = step.querySelector('button')!;
  const confirm = step.querySelectorAll('button')[1];
  const status = step.querySelector('[role="status"]')!;
  const saved = step.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

  expect(step.querySelectorAll('ol li')).toHaveLength(12);
  expect(step.querySelector('ol')?.getAttribute('translate')).toBe('no');
  expect(host.querySelectorAll('h1')).toHaveLength(1);
  expect(step.querySelector('h1')?.textContent?.trim()).toBe('Save your 12 words');
  expect(step.querySelector('h1')?.closest('[translate="no"]')).toBeNull();
  expect(copy.textContent.trim()).toBe('Copy words');
  expect(confirm.disabled).toBe(true);

  copy.click();
  recovery.copyStatus.set('copied');
  harness.detectChanges();

  expect(status.textContent.trim()).toBe("They're still on your clipboard.");
  expect(saved.checked).toBe(false);
  expect(confirm.disabled).toBe(true);

  saved.click();
  harness.detectChanges();

  expect(confirm.disabled).toBe(false);
});
