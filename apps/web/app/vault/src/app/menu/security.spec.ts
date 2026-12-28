import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';

import { VaultWorkspace } from '../db/vault-workspace';
import { VaultSession } from '../shared/vault/vault-session';

import { MenuSecurity } from './security';

function setup(detectPersonal: () => Promise<void>) {
  const busy = signal(false);
  const open = signal(true);
  const explicitLockVersion = signal(0);
  const lockExplicitly = vi.fn(() => {
    explicitLockVersion.update((value) => value + 1);
    open.set(false);
  });

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: Session, useValue: { user: () => null } },
      {
        provide: VaultSession,
        useValue: { knownBindings: () => [{}], canResume: open, explicitLockVersion, lockExplicitly },
      },
    ],
  });

  TestBed.overrideComponent(MenuSecurity, {
    set: {
      providers: [
        {
          provide: VaultWorkspace,
          useValue: {
            busy,
            loading: busy,
            detectPersonal,
            hasBinding: () => false,
            pairingParams: () => null,
            privateResource: { membership: () => null },
            recoveryWordsAvailable: () => true,
          },
        },
      ],
    },
  });
  const fixture = TestBed.createComponent(MenuSecurity);
  const host = fixture.nativeElement as HTMLElement;

  return { busy, fixture, host, lockExplicitly };
}

it('keeps the same lock button while the vault works in the background', async () => {
  const { busy, fixture, host, lockExplicitly } = setup(async () => undefined);

  await fixture.whenStable();

  const button = host.querySelector('button');

  expect(button?.textContent).toBe('Lock now');

  busy.set(true);

  await fixture.whenStable();

  expect(host.querySelector('button')).toBe(button);

  button?.click();

  await fixture.whenStable();

  expect(lockExplicitly).toHaveBeenCalledOnce();
  expect(host.querySelector('button')).toBeNull();
});

it('discovers the vault again when a lock interrupts discovery', async () => {
  let interrupt = (): void => undefined;
  const interrupted = new Promise<void>((_resolve, reject) => {
    interrupt = () => reject(new Error('synthetic-cancellation'));
  });
  const detectPersonal = vi.fn().mockReturnValueOnce(interrupted).mockResolvedValue(undefined);
  const { fixture, host } = setup(detectPersonal);

  await fixture.whenStable();

  host.querySelector('button')?.click();
  interrupt();

  await vi.waitFor(() => expect(fixture.componentInstance.returnPending()).toBe(false));

  expect(detectPersonal).toHaveBeenCalledTimes(2);
});
