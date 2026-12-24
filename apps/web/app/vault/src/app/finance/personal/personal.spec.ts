import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import {
  budgetPeriodContaining,
  emptyLedger,
  ledgerMovementCapacity,
  LedgerMovementLimit,
  type Ledger,
} from '@nive/finance';
import { CryptoContractError, VaultError, type WrappingContext } from '@visomi-stack/shared-db';

import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultMessage } from '../../shared/vault/vault-messages';

import { PersonalActivityState } from './activity/personal-activity-state';
import { LedgerChanges, ledgerChangeError } from './ledger-changes';
import { LedgerStore } from './ledger-store';
import { localDate } from './ledger-view';
import { PersonalFinance } from './personal';

import { button as buttonStyles, linkButton as linkButtonStyles } from '@visomi-stack/web-frontend-ui';

async function setupVault(
  method: WrappingContext['method'] | null | undefined,
  ledger: Ledger = emptyLedger(),
  detect?: () => Promise<void>,
) {
  const ready = signal(false);
  const canWriteObject = signal(false);
  const unlockMethod = signal(method);
  let finishDiscovery!: () => void;
  const discovery = new Promise<void>((resolve) => {
    finishDiscovery = resolve;
  });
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
        { provide: PersonalActivityState, useValue: { visible: () => false, history: () => null } },
        {
          provide: VaultWorkspace,
          useValue: {
            canWriteObject,
            target: () => null,
            vaultReady: ready,
            canPair: () => false,
            notice: () => '',
            privateResource: {
              conflict: () => false,
              pending: () => false,
              membership: () => null,
              recovery: { passphrase: () => '' },
            },
          },
        },
        {
          provide: LedgerStore,
          useValue: {
            open,
            ready,
            upgradeRequired: () => false,
            detect: detect ?? (() => (method === undefined ? discovery : Promise.resolve())),
            lock: () => ready.set(false),
            ledger: () => (ready() ? ledger : null),
            configured: () => (unlockMethod() === undefined ? null : unlockMethod() !== null),
            unlockMethod,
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
    if (!method) {
      return;
    }

    const name = method === 'pin-argon2id' ? 'Unlock with PIN' : 'Unlock your vault';

    expect(button(name)?.disabled).toBe(false);
  });

  return {
    fixture,
    host,
    button,
    fill,
    open,
    ready,
    canWriteObject,
    finishDiscovery,
    unlockMethod,
    getPin: () => submittedPin,
  };
}

it.each([
  [39_999, null],
  [40_000, { remaining: 10_000, nearLimit: false }],
  [47_499, { remaining: 2501, nearLimit: false }],
  [47_500, { remaining: 2500, nearLimit: true }],
  [50_000, { remaining: 0, nearLimit: true }],
])('calculates the Personal capacity status for %i stored transactions', (count, status) => {
  expect(ledgerMovementCapacity(count)).toEqual(status);
});

it('explains why adding a transaction failed at capacity', () => {
  expect(ledgerChangeError(new LedgerMovementLimit())).toBe(
    'We couldn’t add the transaction because you’ve reached your limit. You can still edit existing transactions.',
  );
});

it('leaves setup to the vault page when no vault has been configured', async () => {
  const { host, open } = await setupVault(null);

  expect(host.querySelector('a[appUI="button"]')).toBeNull();
  expect(host.querySelector('#personal-pin')).toBeNull();
  expect(open).not.toHaveBeenCalled();
});

it('makes unlock primary while locked and import primary when an empty vault opens', async () => {
  const { fixture, host, button } = await setupVault('passkey-prf');
  const importLink = () => host.querySelector('a[href="/personal?setup=choose"]');
  const unlock = button('Unlock your vault')!;

  expect(importLink()).toBeNull();
  expect([...unlock.classList]).toEqual(
    expect.arrayContaining(buttonStyles.classes({ variant: 'primary', size: 'md' }).split(' ')),
  );

  unlock.click();

  await fixture.whenStable();

  expect(importLink()?.textContent?.trim()).toBe('Import transactions');
  expect([...importLink()!.classList]).toEqual(
    expect.arrayContaining(linkButtonStyles.classes({ variant: 'primary', size: 'md' }).split(' ')),
  );

  expect([...button('Lock vault')!.classList]).toEqual(
    expect.arrayContaining(buttonStyles.classes({ variant: 'secondary', size: 'md' }).split(' ')),
  );
});

it('shows one connection error when vault discovery cannot reach the server', async () => {
  const detect = vi.fn().mockRejectedValueOnce(new HttpErrorResponse({ status: 0 }));
  const { host } = await setupVault('passkey-prf', emptyLedger(), detect);

  const alerts = [...host.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent?.trim());

  expect(detect).toHaveBeenCalledOnce();
  expect(alerts).toEqual(["Couldn't connect. Try again when the connection is back."]);
});

it('asks for the existing PIN even with PRF available and allows retry after a wrong PIN', async () => {
  const { fixture, host, button, fill, open, getPin } = await setupVault('pin-argon2id');

  expect(host.querySelector('#personal-pin-confirm')).toBeNull();
  expect(button('Unlock your vault')).toBeUndefined();
  open.mockRejectedValueOnce(new VaultError('pin-retry'));

  fill('personal-pin', '999999');
  button('Unlock with PIN')?.click();

  await fixture.whenStable();

  const pin = host.querySelector<HTMLInputElement>('#personal-pin');

  expect(pin?.getAttribute('aria-invalid')).toBe('true');
  expect(pin?.getAttribute('aria-describedby')).toBe('personal-pin-help personal-pin-error');
  expect(host.querySelector('#personal-pin-error')?.textContent).toBe(
    'This PIN didn’t unlock your vault. Check it and try again.',
  );

  expect(host.querySelector('section[aria-labelledby="personal-vault"]')?.textContent).not.toContain('trusted backup');
  expect(button('Lock vault')).toBeUndefined();
  expect([...(open.mock.calls[0]?.[0] ?? [])]).toEqual([0, 0, 0, 0, 0, 0]);
  expect(pin?.value).toBe('');
  expect(document.activeElement).toBe(pin);

  fill('personal-pin', '048261');

  await fixture.whenStable();

  expect(pin?.getAttribute('aria-invalid')).toBeNull();
  expect(pin?.getAttribute('aria-describedby')).toBe('personal-pin-help');
  expect(host.querySelector('#personal-pin-error')?.textContent).toBe('');
  button('Unlock with PIN')?.click();

  await fixture.whenStable();

  expect(getPin()).toBe('048261');
  expect(button('Lock vault')).toBeDefined();
});

it('shows the saved half-month budget when the vault opens', async () => {
  const accountId = 'c4ddc0eb-097c-428d-b480-9a3bbf945718';
  const { start } = budgetPeriodContaining('biweekly', localDate());
  const { fixture, host, button, fill } = await setupVault('pin-argon2id', {
    ...emptyLedger(),
    accounts: [{ id: accountId, name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }],
    budgets: [
      { accountId, category: 'Books', periodKind: 'biweekly', periodStart: start, limitMinor: '3000', basisMonths: [] },
    ],
  });

  fill('personal-pin', '048261');
  button('Unlock with PIN')?.click();

  await fixture.whenStable();

  expect(host.querySelectorAll('#personal-add-account')).toHaveLength(1);
  expect(host.querySelector<HTMLSelectElement>('#budget-kind')?.value).toBe('biweekly');
  expect(host.querySelector('[aria-label="Budget lines"] h3')?.textContent).toBe('Books');
});

it('reopens an existing passkey vault with its passkey', async () => {
  const { fixture, host, button, open, canWriteObject } = await setupVault('passkey-prf');

  expect(host.querySelector('#personal-pin')).toBeNull();
  button('Unlock your vault')?.click();

  await fixture.whenStable();

  expect(open).toHaveBeenCalledWith(undefined);
  expect(button('Lock vault')).toBeDefined();
  expect(document.activeElement).toBe(button('Lock vault'));
  expect(button('Add account')?.disabled).toBe(true);

  canWriteObject.set(true);

  await fixture.whenStable();

  expect(button('Add account')?.disabled).toBe(false);
});

it('keeps the account name field focused when unlock finishes after the ledger renders', async () => {
  const { fixture, host, button, fill, open, ready } = await setupVault('pin-argon2id');
  let finishOpening!: () => void;
  const opening = new Promise<void>((resolve) => {
    finishOpening = resolve;
  });

  open.mockImplementationOnce(() => {
    ready.set(true);

    return opening;
  });

  fill('personal-pin', '048261');
  button('Unlock with PIN')?.click();

  await fixture.whenStable();

  const name = host.querySelector<HTMLInputElement>('#personal-account-name')!;

  name.focus();
  expect(document.activeElement).toBe(name);

  finishOpening();

  await opening;

  await fixture.whenStable();

  expect(document.activeElement).toBe(name);
});

it.each([
  [new CryptoContractError('integrity-failure'), vaultMessage('integrity-failure')],
  [new Error('Synthetic service failure'), 'We couldn’t unlock your vault. Try again.'],
])('shows %s as a section-level unlock error', async (error, message) => {
  const { fixture, host, button, fill, open } = await setupVault('pin-argon2id');

  open.mockRejectedValueOnce(error);
  fill('personal-pin', '048261');
  button('Unlock with PIN')?.click();

  await fixture.whenStable();

  expect(host.querySelector('section[aria-labelledby="personal-vault"] [role="alert"]')?.textContent).toBe(message);
  expect(host.querySelector('#personal-pin')?.getAttribute('aria-invalid')).toBeNull();
  expect(host.querySelector('#personal-pin')?.getAttribute('aria-describedby')).toBe('personal-pin-help');
});

it('paints Personal finances and the vault card while the binding is being checked', async () => {
  const { host, finishDiscovery, unlockMethod } = await setupVault(undefined);
  const heading = host.querySelector('h1');
  const vaultHeading = host.querySelector('#personal-vault');

  expect(heading?.textContent).toContain('Personal finances');
  expect(host.querySelector('app-loading-skeleton[shape="form"]')).not.toBeNull();
  expect(host.querySelector('app-loading-skeleton[shape="summary"]')).not.toBeNull();
  expect(host.querySelector('app-centered-loader')).toBeNull();

  unlockMethod.set('pin-argon2id');
  finishDiscovery();

  await vi.waitFor(() => expect(host.querySelector('#personal-pin')).not.toBeNull());

  expect(host.querySelector('app-loading-skeleton')).toBeNull();
  expect(host.querySelector('h1')).toBe(heading);
  expect(host.querySelector('#personal-vault')).toBe(vaultHeading);
});
