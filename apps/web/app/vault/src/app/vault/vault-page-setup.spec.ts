import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { syntheticHybridPolicy } from '@visomi-stack/shared-db';
import { Session } from '@nive/web-angular/auth/session/session';

import { DatabaseHttp } from '../shared/db/http';
import { UnlockCapabilities } from '../shared/vault/unlock-capabilities';
import { VaultResource } from '../db/vault-resource';
import { VaultProfile } from '../db/vault-profile';
import { VaultWorkspaces } from '../db/vault-workspaces';
import { VaultWorkspace } from '../db/vault-workspace';

import { VaultPage } from './vault-page';
import { VaultNavigation } from './vault-navigation';

import { button as buttonStyles, linkButton as linkButtonStyles } from '@visomi-stack/web-frontend-ui';

afterEach(() => vi.unstubAllGlobals());

async function setup(fresh = false) {
  const recovery = {
    pin: signal(''),
    recoveryDownload: signal(''),
    passphrase: signal('synthetic phrase for test use only'),
    recoverySaved: signal(false),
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
            policy: syntheticHybridPolicy,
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
  const { harness, host, recovery, workspace } = await setup();
  const card = host.querySelector('[aria-labelledby="vault-setup-heading"]')!;
  const button = (label: string) =>
    [...card.querySelectorAll('button')].find((candidate) => candidate.textContent.trim() === label)!;
  const warning = () => card.querySelector('#vault-pin-warning');

  expect(card.firstElementChild?.textContent).toBe('Step 1 of 3');
  expect(card.querySelector('h2')?.textContent?.trim()).toBe('Choose how to unlock your vault');
  expect(card.querySelector('[appUI="card"]')).toBeNull();
  expect(warning()).toBeNull();

  const usePin = button('Use a PIN instead');

  usePin.focus();
  usePin.click();

  await harness.fixture.whenStable();

  expect(workspace.pinSetupSelected()).toBe(true);
  expect(host.ownerDocument.activeElement).toBe(card.querySelector('#vault-pin'));
  expect(card.querySelector('h2')?.textContent?.trim()).toBe('Set up a PIN');
  expect(warning()?.textContent?.trim().replaceAll(/\s+/g, ' ')).toContain(
    'A PIN is easier to guess than a fingerprint. Use one only if your device has no other option.',
  );

  expect(warning()?.querySelector('a')?.getAttribute('href')).toBe('/en/help/#vault-pin');

  expect(warning()?.nextElementSibling?.textContent).toContain('Setup requires a connection.');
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
  expect(host.ownerDocument.activeElement).toBe(button('Set up with a passkey'));
  expect(warning()).toBeNull();
  expect(card.querySelector('form')).toBeNull();

  recovery.recoveryDownload.set('blob:synthetic-recovery');

  await harness.fixture.whenStable();

  const step = host.querySelector('[aria-labelledby="vault-recovery-heading"]');

  expect(step?.firstElementChild?.textContent).toBe('Step 2 of 3');
});

it.each([true, false])('offers the recovery actions for touch capability %s', async (touch) => {
  const matchMedia = vi.fn(() => ({ matches: touch }));

  vi.stubGlobal('matchMedia', matchMedia);

  const { harness, host, recovery } = await setup();

  recovery.recoveryDownload.set('blob:synthetic-recovery');
  harness.detectChanges();

  await harness.fixture.whenStable();

  const step = host.querySelector('[aria-labelledby="vault-recovery-heading"]')!;
  const download = () => step.querySelector<HTMLAnchorElement>('a[download]');
  const copy = step.querySelector('button')!;
  const confirm = step.querySelectorAll('button')[1];
  const status = step.querySelector('[role="status"]')!;

  expect(matchMedia).toHaveBeenCalledWith('(pointer: coarse) and (hover: none)');
  expect(copy.textContent.trim()).toBe('Copy recovery key');
  expect([...copy.classList]).toEqual(
    expect.arrayContaining(buttonStyles.classes({ variant: touch ? 'primary' : 'secondary', size: 'md' }).split(' ')),
  );

  expect(confirm.disabled).toBe(true);

  if (touch) {
    expect(download()).toBeNull();
  } else {
    expect([...download()!.classList]).toEqual(
      expect.arrayContaining(linkButtonStyles.classes({ variant: 'primary', size: 'md' }).split(' ')),
    );
  }

  recovery.copyStatus.set('failed');
  harness.detectChanges();

  expect(download()?.textContent.trim()).toBe('Download recovery key (.txt)');
  expect(status.textContent.trim()).toBe('Couldn’t copy the recovery key. You can download it instead.');
  expect(confirm.disabled).toBe(true);

  recovery.copyStatus.set('copied');
  recovery.recoverySaved.set(true);
  harness.detectChanges();

  expect(status.textContent.trim()).toBe('Recovery key copied.');
  expect(confirm.disabled).toBe(false);
});
