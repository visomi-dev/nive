import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { VaultWorkspace } from '../db/vault-workspace';

import { VaultPage } from './vault-page';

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
  }).overrideComponent(VaultPage, {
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

  const fixture = TestBed.createComponent(VaultPage);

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
