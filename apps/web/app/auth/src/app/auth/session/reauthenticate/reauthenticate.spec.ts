import { HttpErrorResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { Session } from '@nive/web-angular/auth/session/session';
import { Methods } from '@nive/web-angular/auth/session/methods';
import { CombinedStepUp } from '@nive/web-angular/auth/shared/combined-step-up';
import { Passwords } from '@nive/web-angular/auth/password/passwords';
import { Google } from '@nive/web-angular/auth/google/google';

import { Reauthenticate } from './reauthenticate';

const pending = { flowId: 'synthetic-google-reauth', expiresAt: '2099-01-01T00:00:00Z', factor: 'email' as const };
const verifyGoogle = vi.fn();
const verifyPassword = vi.fn();
const startStepUp = vi.fn();
const complete = vi.fn();

beforeEach(() => {
  verifyGoogle.mockReset().mockResolvedValue(undefined);
  verifyPassword.mockReset().mockResolvedValue(undefined);
  startStepUp.mockReset().mockResolvedValue(true);
  complete.mockReset().mockResolvedValue(true);
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      Journey,
      { provide: CombinedStepUp, useValue: { start: startStepUp } },
      { provide: Session, useValue: { full: () => true, loadProviders: async () => undefined } },
      {
        provide: AuthNavigation,
        useFactory: () => {
          const router = inject(Router);

          return {
            complete,
            returnPath: () => '/security/password',
            returnRoute: () => router.parseUrl('/security/password'),
          };
        },
      },
    ],
  });

  TestBed.overrideComponent(Reauthenticate, {
    set: {
      providers: [
        Action,
        { provide: Google, useValue: { verify: verifyGoogle } },
        { provide: Passwords, useValue: { completeReauth: verifyPassword } },
        { provide: Methods, useValue: { list: async () => ({ google: [], passkeys: [], password: false }) } },
      ],
    },
  });
});

it('can retry a cancelled vault step-up without completing reauthentication locally', async () => {
  const fixture = TestBed.createComponent(Reauthenticate);
  const page = fixture.componentInstance;
  const completed = vi.fn();

  fixture.componentRef.setInput('embedded', true);
  page.completed.subscribe(completed);

  await fixture.whenStable();

  page.methods.set({
    google: [],
    passkeys: [{ id: 'synthetic', label: 'Synthetic passkey' }],
    password: false,
    totp: false,
  });

  fixture.detectChanges();

  const host = fixture.nativeElement as HTMLElement;
  const confirm = host.querySelector<HTMLButtonElement>('button[type="button"]');

  expect(confirm?.disabled).toBe(false);
  startStepUp.mockRejectedValueOnce(Object.assign(new Error('Synthetic cancellation'), { name: 'NotAllowedError' }));
  confirm!.click();

  await vi.waitFor(() => expect(page.action.error()).toContain('The request was canceled'));

  expect(completed).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
  fixture.detectChanges();
  confirm!.click();

  await vi.waitFor(() => expect(startStepUp).toHaveBeenCalledTimes(2));

  expect(startStepUp).toHaveBeenLastCalledWith('/security/password');
  expect(completed).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
});

it('cancels an in-place confirmation and discards its factor challenge', async () => {
  const fixture = TestBed.createComponent(Reauthenticate);
  const page = fixture.componentInstance;
  const cancelled = vi.fn();
  const journey = TestBed.inject(Journey);

  fixture.componentRef.setInput('embedded', true);
  page.cancelled.subscribe(cancelled);

  await fixture.whenStable();

  page.pending.set({ ...pending, method: 'google' });
  TestBed.inject(Journey).start('google', pending);
  page.cancel();
  expect(journey.challenge()).toBeNull();
  expect(cancelled).toHaveBeenCalledOnce();
  expect(complete).not.toHaveBeenCalled();
});

it('keeps a Google email challenge and verifies it before completing reauthentication', async () => {
  const fixture = TestBed.createComponent(Reauthenticate);
  const page = fixture.componentInstance;
  const journey = TestBed.inject(Journey);

  await fixture.whenStable();

  page.pending.set({ ...pending, method: 'google' });
  TestBed.inject(Journey).start('google', pending);

  await fixture.whenStable();

  expect(page.pending()).toEqual({ ...pending, method: 'google' });
  expect(journey.challenge()).toMatchObject({ ...pending, purpose: 'google' });
  expect(fixture.nativeElement.querySelector('app-code-entry')).not.toBeNull();
  expect(fixture.nativeElement.textContent).toContain(
    'Enter the code we sent to your email to finish signing in with Google.',
  );

  expect(complete).not.toHaveBeenCalled();
  page.verify('001234');

  await fixture.whenStable();

  expect(verifyGoogle).toHaveBeenCalledExactlyOnceWith(pending.flowId, '001234');
  expect(verifyPassword).not.toHaveBeenCalled();
  expect(journey.challenge()).toBeNull();
  expect(complete).toHaveBeenCalledOnce();
});

it('keeps failed Google verification available for correction without granting recent proof', async () => {
  verifyGoogle.mockRejectedValueOnce(new HttpErrorResponse({ status: 400, error: { error: 'verification_failed' } }));
  const fixture = TestBed.createComponent(Reauthenticate);
  const page = fixture.componentInstance;

  await fixture.whenStable();

  page.pending.set({ ...pending, method: 'google' });
  TestBed.inject(Journey).start('google', pending);
  page.verify('001234');

  await fixture.whenStable();

  expect(complete).not.toHaveBeenCalled();
  expect(page.pending()).toMatchObject({ flowId: pending.flowId, method: 'google' });
  expect(page.action.error()).toContain('We couldn’t verify these details.');
  page.verify('005678');

  await fixture.whenStable();

  expect(verifyGoogle).toHaveBeenLastCalledWith(pending.flowId, '005678');
  expect(complete).toHaveBeenCalledOnce();
});

it('still verifies password factors through the password endpoint', async () => {
  const fixture = TestBed.createComponent(Reauthenticate);
  const page = fixture.componentInstance;

  await fixture.whenStable();

  page.pending.set({ ...pending, method: 'password', factor: 'totp' });
  page.backup.set(true);
  page.verify('SYNTHETIC-BACKUP');

  await fixture.whenStable();

  expect(verifyPassword).toHaveBeenCalledExactlyOnceWith(pending.flowId, {
    kind: 'recovery_code',
    code: 'SYNTHETIC-BACKUP',
  });

  expect(verifyGoogle).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledOnce();
});
