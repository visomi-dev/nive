import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { emptyLedger } from '@nive/finance';
import { VaultError, type WrappingContext } from '@visomi-stack/shared-db';

import { Navigation } from '../../shared/navigation';
import { UnlockCapabilities } from '../../shared/vault/unlock-capabilities';
import { vaultMessage } from '../../shared/vault/vault-messages';

import { LedgerStore } from './ledger-store';
import { LocalAgent, type ImportProposal } from './local-agent';
import { PersonalFinance } from './personal';
import { Inbox } from './runtime-inbox/inbox';

async function setupVault(method: WrappingContext['method'] | null, support: 'available' | 'unavailable') {
  const ready = signal(false);
  const prf = signal(support);
  let submittedPin: string | undefined;
  const open = vi.fn(async (pin?: Uint8Array) => {
    submittedPin = pin && new TextDecoder().decode(pin);
    ready.set(true);
  });

  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  TestBed.overrideComponent(PersonalFinance, {
    set: {
      providers: [
        { provide: Inbox, useValue: { movementProposal: () => null } },
        { provide: LocalAgent, useValue: { importProposal: () => null, proposal: () => null, connected: () => false } },
        { provide: Navigation, useValue: { headingFocus: () => null } },
        { provide: UnlockCapabilities, useValue: { prf, unavailable: () => prf.set('unavailable') } },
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

  return { fixture, host, button, fill, open, getPin: () => submittedPin };
}

it('defaults to creating with a passkey when PRF is available', async () => {
  const { fixture, button, open } = await setupVault(null, 'available');

  expect(button('Use a PIN instead')).toBeDefined();
  expect(button('Create personal vault with a PIN')).toBeUndefined();

  button('Create personal vault with a passkey')?.click();

  await fixture.whenStable();

  expect(open).toHaveBeenCalledWith(undefined);
  expect(button('Lock vault')).toBeDefined();
});

it('lets the user choose PIN setup and rejects a mismatched confirmation', async () => {
  const { fixture, host, button, fill, open } = await setupVault(null, 'available');

  button('Use a PIN instead')?.click();

  await fixture.whenStable();

  const pin = host.querySelector<HTMLInputElement>('#personal-pin');

  expect(document.activeElement).toBe(pin);
  expect(button('Use a passkey instead')).toBeDefined();
  expect(host.querySelector('#personal-pin-warning')?.textContent).toContain('try every PIN offline');

  fill('personal-pin', '048261');
  fill('personal-pin-confirm', '048262');
  button('Create personal vault with a PIN')?.click();

  await fixture.whenStable();

  expect(open).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(vaultMessage('pin-invalid'));
  expect(pin?.value).toBe('');
  expect(document.activeElement).toBe(pin);
});

it('creates a PIN vault when PRF is unavailable and clears the PIN bytes', async () => {
  const { fixture, button, fill, open, getPin } = await setupVault(null, 'unavailable');

  expect(button('Create personal vault with a passkey')).toBeUndefined();

  fill('personal-pin', '048261');
  fill('personal-pin-confirm', '048261');
  button('Create personal vault with a PIN')?.click();

  await fixture.whenStable();

  expect(getPin()).toBe('048261');
  expect([...(open.mock.calls[0]?.[0] ?? [])]).toEqual([0, 0, 0, 0, 0, 0]);
  expect(button('Lock vault')).toBeDefined();
});

it('asks for the existing PIN even with PRF available and allows retry after a wrong PIN', async () => {
  const { fixture, host, button, fill, open, getPin } = await setupVault('pin-argon2id', 'available');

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
  const { fixture, host, button, open } = await setupVault('passkey-prf', 'unavailable');

  expect(host.querySelector('#personal-pin')).toBeNull();
  button('Unlock with vault passkey')?.click();

  await fixture.whenStable();

  expect(open).toHaveBeenCalledWith(undefined);
  expect(button('Lock vault')).toBeDefined();
});

it('keeps the open local importer mounted when an agent batch arrives', async () => {
  const proposal = signal<ImportProposal | null>(null);

  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  TestBed.overrideComponent(PersonalFinance, {
    set: {
      providers: [
        { provide: Inbox, useValue: { movementProposal: () => null } },
        { provide: LocalAgent, useValue: { importProposal: proposal, proposal: () => null, connected: () => false } },
        {
          provide: LedgerStore,
          useValue: { ledger: emptyLedger, ready: () => true, detect: vi.fn(), configured: () => true },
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
