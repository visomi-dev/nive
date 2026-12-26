import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { VaultWorkspace } from '../../db/vault-workspace';

import { VaultDevices } from './vault-devices';

afterEach(() => vi.restoreAllMocks());

it.each([true, false])('restores focus after Escape with the invoking member present = %s', async (present) => {
  const errors = vi.spyOn(console, 'error');
  const epoch = signal(1);
  const hasMember = signal(true);
  const busy = signal(false);

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: VaultWorkspace,
        useValue: {
          busy,
          vault: { cancellation: () => new AbortController().signal },
          backedSample: true,
          pinSetupSelected: () => false,
          privateResource: {
            membership: () =>
              hasMember()
                ? {
                    registry: { devices: [] },
                    verified: {
                      records: [],
                      head: { members: new Map(), pin: { epoch: epoch(), checkpoint: 'synthetic-checkpoint' } },
                    },
                  }
                : null,
          },
        },
      },
    ],
  }).overrideComponent(VaultDevices, {
    set: {
      template: `
        <h2 #accessHeading tabindex="-1">Vault access</h2>
        @if (workspace.privateResource.membership(); as access) {
          @for (revision of [access.verified.head.pin.epoch]; track revision) {
            <button
              id="vault-revoke-other-device"
              #accessTrigger
              (click)="reviewAccess(accessTrigger, 'other-device')"
            >Revoke device</button>
          }
        }
        <dialog
          appUI
          #accessDialog="appUIDialog"
          (cancel)="cancelAccess($event)"
        >
          <button>Cancel</button>
        </dialog>
      `,
    },
  });

  const fixture = TestBed.createComponent(VaultDevices);

  await fixture.whenStable();

  const host: HTMLElement = fixture.nativeElement;
  const original = host.querySelector<HTMLButtonElement>('#vault-revoke-other-device')!;
  const dialog = host.querySelector('dialog')!;
  const showModal = vi.fn(() => dialog.setAttribute('open', ''));
  const close = vi.fn(() => dialog.removeAttribute('open'));

  Object.defineProperties(dialog, { showModal: { value: showModal }, close: { value: close } });
  original.click();

  await fixture.whenStable();

  expect(showModal).toHaveBeenCalledOnce();
  busy.set(true);
  epoch.set(2);
  hasMember.set(present);

  await fixture.whenStable();

  const cancel = dialog.querySelector('button')!;
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });

  expect(original.isConnected).toBe(false);
  cancel.focus();
  cancel.dispatchEvent(escape);

  await fixture.whenStable();

  expect(escape.defaultPrevented).toBe(true);
  expect(close).toHaveBeenCalledOnce();
  expect(dialog.open).toBe(false);
  const target = host.querySelector(present ? '#vault-revoke-other-device' : 'h2');

  expect(target).toBeTruthy();
  expect(host.ownerDocument.activeElement).toBe(target);
  expect(errors).not.toHaveBeenCalled();
});

it('shows the current device first and keeps other owners and backups out of the list', async () => {
  const members = new Map([
    ['other-device', { challenge: { ownerId: 'me' }, memberKind: 'device' }],
    ['this-device', { challenge: { ownerId: 'me' }, memberKind: 'device' }],
    ['my-backup', { challenge: { ownerId: 'me' }, memberKind: 'recovery' }],
    ['household-member', { challenge: { ownerId: 'other' }, memberKind: 'device' }],
  ]);

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: VaultWorkspace,
        useValue: {
          household: true,
          canPair: () => false,
          vaultReady: () => true,
          notice: () => '',
          privateResource: {
            membership: () => ({
              deviceId: 'this-device',
              verified: { head: { members } },
              registry: {
                phase: 'ready',
                devices: [...members.keys()].map((id) => ({ id, approvedAt: '2026-12-25T18:00:00Z' })),
              },
            }),
          },
        },
      },
    ],
  });

  const fixture = TestBed.createComponent(VaultDevices);

  await fixture.whenStable();

  const host: HTMLElement = fixture.nativeElement;
  const rows = [...host.querySelectorAll('li')];

  expect(rows.map((row) => row.id)).toEqual(['vault-member-this-device', 'vault-member-other-device']);
  expect(rows[0].textContent?.trim()).toBe('This device');
  expect(rows[0].querySelector('button')).toBeNull();

  const remove = rows[1].querySelector('button');

  expect(remove?.querySelector('time')?.dateTime).toBe('2026-12-25T18:00:00Z');
  expect(remove?.textContent).toMatch(/Another device\s*Dec 25, 2026\s*Remove/);
  expect(remove?.hasAttribute('aria-label')).toBe(false);
  expect(host.textContent).toContain('Household vault');
});

it.each(['short', 'long', 'failure'] as const)('reserves the device list during a %s wait', (outcome) => {
  const loading = signal(true);
  const notice = signal('');

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: VaultWorkspace,
        useValue: {
          canPair: () => false,
          vaultReady: () => false,
          workspaces: () => null,
          loading,
          notice,
          privateResource: { membership: () => null },
        },
      },
    ],
  });

  document.documentElement.style.setProperty('--ui-loading-delay-ms', '2200');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  try {
    const fixture = TestBed.createComponent(VaultDevices);

    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;

    expect(host.querySelector('h1')?.textContent?.trim()).toBe('Devices');
    expect(host.textContent).toContain('Personal vault');
    vi.advanceTimersByTime(outcome === 'long' ? 2199 : 100);
    fixture.detectChanges();
    expect(host.querySelector('[data-loading-skeleton]')).toBeNull();

    if (outcome === 'long') {
      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect(host.querySelector('[data-loading-skeleton]')).toBeTruthy();
    }

    loading.set(false);

    if (outcome === 'failure') {
      notice.set('We couldn’t load devices. Try again.');
    }

    fixture.detectChanges();
    expect(host.querySelector('app-loading-skeleton')).toBeNull();

    if (outcome === 'failure') {
      expect(host.querySelector('[role="status"]')?.textContent).toContain('Try again.');
    }
  } finally {
    vi.useRealTimers();
    document.documentElement.style.removeProperty('--ui-loading-delay-ms');
  }
});
