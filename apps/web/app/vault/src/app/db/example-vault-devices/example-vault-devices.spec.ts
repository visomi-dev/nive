import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { VaultPasskeyUse, WrappingContext } from '@visomi-stack/shared-db';
import { Navigation } from '@nive/web-angular/shared/navigation';
import { Session } from '@nive/web-angular/auth/session/session';

import { VaultSession } from '../../shared/vault/vault-session';
import { vaultLocalKey } from '../vault-contracts';
import { ExampleVaultPairing } from '../example-vault-pairing';

import { ExampleVaultDevices } from './example-vault-devices';

const target = {
  product: 'synthetic-example' as const,
  tenantId: '11111111-1111-4111-8111-111111111111',
  scopeId: '22222222-2222-4222-8222-222222222222',
  objectId: '33333333-3333-4333-8333-333333333333',
};

it('excludes legacy recovery controls while leaving their labels translatable', async () => {
  const { element } = await fixture(false);

  for (const id of ['recover-vault-phrase', 'recover-vault-text', 'recover-vault-file']) {
    expect(element.querySelector(`#${id}`)?.getAttribute('translate')).toBe('no');
    expect(element.querySelector(`label[for="${id}"]`)).not.toBeNull();
    expect(element.querySelector(`label[for="${id}"]`)?.closest('[translate="no"]')).toBeNull();
  }
});

async function fixture(enrolled: boolean) {
  const account = new AbortController();
  const initialNavigation = new AbortController();
  const context = signal({ cancellation: initialNavigation.signal });
  const unlocked = signal<WrappingContext | undefined>(undefined);
  const binding: WrappingContext = {
    key: { ...vaultLocalKey(target), generation: 1 },
    ownerId: target.tenantId,
    deviceId: target.objectId,
    method: 'pin-argon2id',
    methodId: 'A'.repeat(43),
    origin: 'https://example.test',
  };
  const enroll = vi.fn<
    (binding: WrappingContext, rpId: string, use: VaultPasskeyUse, abortSignal: AbortSignal) => Promise<void>
  >(async () => new Promise(() => undefined));

  const local = signal(binding);
  const paired = signal(false);
  const ready = signal(!enrolled);
  const vaultUse = signal<VaultPasskeyUse | undefined>('personal');

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: Session,
        useValue: { full: signal(true), operationVersion: signal(1), cancellation: () => account.signal },
      },
      { provide: Navigation, useValue: { context } },
      {
        provide: VaultSession,
        useValue: {
          localLatestBinding: async () => local(),
          localAlternate: async () => undefined,
          canResume: (selected: WrappingContext) => unlocked() === selected,
          cancellation: () => account.signal,
          enrollAlternate: enroll,
        },
      },
    ],
  }).overrideComponent(ExampleVaultDevices, {
    set: {
      providers: [
        {
          provide: ExampleVaultPairing,
          useValue: {
            initialize: vi.fn().mockResolvedValue(undefined),
            ready,
            paired,
            message: () => '',
            phase: () => null,
            passkeyAction: () => null,
            verifyingCode: () => false,
            reviewFailure: () => null,
            existing: () => (enrolled ? binding : null),
            pending: () => null,
            approverReady: () => false,
            loadReview: vi.fn(),
            recoveryPassphrase: () => '',
            recoveryReauth: () => false,
            recoveryResults: () => [],
            hasUnfinishedRecovery: () => false,
            recoveryMode: () => 'file',
            recoveryVerified: () => true,
            recoveredFileIdentity: () => undefined,
            recoveryInput: () => new File([], 'synthetic-recovery.txt'),
            capabilities: { prf: () => 'available' },
            pinSelected: () => false,
            busy: () => true,
            mayCreatePasskey: () => false,
            vaultUse,
          },
        },
      ],
    },
  });

  const view = TestBed.createComponent(ExampleVaultDevices);
  const element = view.nativeElement as HTMLElement;

  view.componentRef.setInput('target', target);
  view.componentRef.setInput('backed', true);
  view.componentRef.setInput('rpId', 'example.test');
  view.detectChanges();

  await view.whenStable();

  view.detectChanges();

  return { view, element, unlocked, binding, enroll, context, initialNavigation, paired, local, vaultUse };
}

it('offers enrollment only for the matching unlocked vault and clears it on navigation', async () => {
  const { view, element, unlocked, binding, enroll, context, initialNavigation, vaultUse } = await fixture(true);
  const add = () =>
    [...element.querySelectorAll('button')].find(({ textContent }) => textContent?.trim() === 'Add a passkey');

  await vi.waitFor(() => {
    view.detectChanges();

    expect(element.textContent).toContain('PIN (primary)');
  });

  expect(add()).toBeUndefined();

  unlocked.set(binding);
  vaultUse.set(undefined);
  view.detectChanges();

  expect(add()).toBeUndefined();

  vaultUse.set('household');
  view.detectChanges();

  add()?.click();
  expect(enroll).toHaveBeenCalledOnce();
  expect(enroll.mock.calls[0][2]).toBe('household');

  initialNavigation.abort();
  context.set({ cancellation: new AbortController().signal });
  expect(enroll.mock.calls[0][3].aborted).toBe(true);
});

it('omits the creation control when a vault credential is already registered', async () => {
  const { element } = await fixture(false);

  expect(element.textContent).toContain('Recover with fingerprint or face');
  expect(element.textContent).not.toContain('Create my passkey');
});

it('keeps the vault link hidden while recovery replaces a competing setup wrapper', async () => {
  const { view, element, paired, local, binding } = await fixture(false);
  const vaultLinks = () =>
    [...element.querySelectorAll('a')].filter((link) => link.textContent.trim() === 'Unlock your vault');

  await Promise.resolve();

  view.detectChanges();

  expect(element.textContent).toContain('Recover with fingerprint or face');
  expect(vaultLinks()).toHaveLength(0);
  expect(element.querySelector('#vault-local-methods')).toBeNull();

  local.set({ ...binding, method: 'passkey-prf', use: 'personal' as const, methodId: 'AQ' });
  paired.set(true);

  await vi.waitFor(() => {
    view.detectChanges();

    expect(element.querySelector('#vault-local-methods')?.parentElement?.textContent).toContain('Passkey (primary)');
  });

  expect(vaultLinks()).toHaveLength(1);
  const link = new URL(vaultLinks()[0].href, 'https://example.test');

  expect(Object.fromEntries(link.searchParams)).toEqual({
    tenantId: target.tenantId,
    scopeId: target.scopeId,
    objectId: target.objectId,
  });
});
