import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { emptyLedger } from '@nive/finance';
import { VaultError, type WrappingContext } from '@visomi-stack/shared-db';

import { Navigation } from '../../shared/navigation';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultMessage } from '../../shared/vault/vault-messages';

import { LedgerChanges } from './ledger-changes';
import { LedgerStore } from './ledger-store';
import { LocalAgent, type ImportProposal } from './local-agent';
import { PersonalFinance } from './personal';
import { Inbox } from './runtime-inbox/inbox';

async function setupVault(method: WrappingContext['method'] | null) {
  const ready = signal(false);
  const canWriteObject = signal(false);
  let submittedPin: string | undefined;
  const open = vi.fn(async (pin?: Uint8Array) => {
    submittedPin = pin && new TextDecoder().decode(pin);
    ready.set(true);
  });

  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  TestBed.overrideComponent(PersonalFinance, {
    set: {
      providers: [
        LedgerChanges,
        {
          provide: VaultWorkspace,
          useValue: {
            canWriteObject,
            notice: () => '',
            privateResource: { conflict: () => false, pending: () => false },
          },
        },
        { provide: Inbox, useValue: { movementProposal: () => null } },
        { provide: LocalAgent, useValue: { importProposal: () => null, proposal: () => null, connected: () => false } },
        { provide: Navigation, useValue: { headingFocus: () => null } },
        {
          provide: LedgerStore,
          useValue: {
            open,
            ready,
            detect: vi.fn(),
            lock: () => ready.set(false),
            ledger: () => (ready() ? emptyLedger() : null),
            configured: () => method !== null,
            unlockMethod: () => method,
          },
        },
      ],
    },
  });
  const fixture = TestBed.createComponent(PersonalFinance);
  const host = fixture.nativeElement as HTMLElement;
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((control) => control.textContent?.trim() === name);
  const fill = (id: string, value: string) => {
    const control = host.querySelector<HTMLInputElement>(`#${id}`)!;

    control.value = value;
    control.dispatchEvent(new Event('input', { bubbles: true }));
  };

  await fixture.whenStable();

  await vi.waitFor(() => {
    if (method === null) {
      return;
    }

    const name = method === 'pin-argon2id' ? 'Unlock with PIN' : 'Unlock with vault passkey';

    expect(button(name)?.disabled).toBe(false);
  });

  return { fixture, host, button, fill, open, canWriteObject, getPin: () => submittedPin };
}

it('links to shared vault setup when the browser has no binding', async () => {
  const { host, open } = await setupVault(null);

  const link = [...host.querySelectorAll<HTMLAnchorElement>('a')].find(
    (control) => control.textContent?.trim() === 'Set up or link your vault',
  );

  expect(link?.getAttribute('href')).toBe('/vault');
  expect(host.querySelector('#personal-pin')).toBeNull();
  expect(open).not.toHaveBeenCalled();
});

it('asks for the existing PIN even with PRF available and allows retry after a wrong PIN', async () => {
  const { fixture, host, button, fill, open, getPin } = await setupVault('pin-argon2id');

  expect(host.querySelector('#personal-pin-confirm')).toBeNull();
  expect(button('Unlock with vault passkey')).toBeUndefined();
  open.mockRejectedValueOnce(new VaultError('corrupt'));

  fill('personal-pin', '999999');
  button('Unlock with PIN')?.click();

  await fixture.whenStable();

  const pin = host.querySelector<HTMLInputElement>('#personal-pin');

  expect(host.querySelector('[role="alert"]')?.textContent).toBe(vaultMessage('corrupt'));
  expect(button('Lock vault')).toBeUndefined();
  expect([...(open.mock.calls[0]?.[0] ?? [])]).toEqual([0, 0, 0, 0, 0, 0]);
  expect(pin?.value).toBe('');
  expect(document.activeElement).toBe(pin);

  fill('personal-pin', '048261');
  button('Unlock with PIN')?.click();

  await fixture.whenStable();

  expect(getPin()).toBe('048261');
  expect(button('Lock vault')).toBeDefined();
});

it('reopens an existing passkey vault with its passkey', async () => {
  const { fixture, host, button, open, canWriteObject } = await setupVault('passkey-prf');

  expect(host.querySelector('#personal-pin')).toBeNull();
  button('Unlock with vault passkey')?.click();

  await fixture.whenStable();

  expect(open).toHaveBeenCalledWith(undefined);
  expect(button('Lock vault')).toBeDefined();
  expect(button('Add account')?.disabled).toBe(true);

  canWriteObject.set(true);

  await fixture.whenStable();

  expect(button('Add account')?.disabled).toBe(false);
});

it('keeps the open local importer mounted when an agent batch arrives', async () => {
  const proposal = signal<ImportProposal | null>(null);

  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  TestBed.overrideComponent(PersonalFinance, {
    set: {
      providers: [
        LedgerChanges,
        {
          provide: VaultWorkspace,
          useValue: {
            canWriteObject: () => true,
            notice: () => '',
            privateResource: { conflict: () => false, pending: () => false },
          },
        },
        { provide: Inbox, useValue: { movementProposal: () => null } },
        { provide: LocalAgent, useValue: { importProposal: proposal, proposal: () => null, connected: () => false } },
        {
          provide: LedgerStore,
          useValue: {
            ledger: emptyLedger,
            ready: () => true,
            detect: vi.fn(),
            configured: () => true,
            unlockMethod: () => 'passkey-prf',
          },
        },
        { provide: Navigation, useValue: { headingFocus: () => null } },
      ],
    },
  });
  const fixture = TestBed.createComponent(PersonalFinance);

  await fixture.whenStable();

  const host = fixture.nativeElement as HTMLElement;
  const importer = host.querySelector('app-local-import details') as HTMLDetailsElement;

  importer.open = true;
  const id = crypto.randomUUID();

  proposal.set({
    id,
    digest: 'd'.repeat(64),
    expiresAt: Date.now() + 60_000,
    batch: {
      requestId: id,
      groups: [
        {
          account: null,
          budgets: [],
          rows: [
            {
              source: { format: 'csv', row: 2 },
              kind: null,
              date: null,
              currency: null,
              amountMinor: null,
              note: '',
              category: null,
              needsReview: true,
            },
          ],
        },
      ],
    },
  });

  await fixture.whenStable();

  expect(host.querySelector('app-import-review')).not.toBeNull();
  expect(host.querySelector('app-local-import details')).toBe(importer);
  expect(importer.open).toBe(true);
});
