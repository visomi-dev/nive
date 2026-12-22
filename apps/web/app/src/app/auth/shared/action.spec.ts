import { Component, inject, PLATFORM_ID } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { Action, errorMessage } from '@nive/web-angular/auth/shared/action';

import { BackupDisplay } from '../totp/backup-display/backup-display';

@Component({
  imports: [BackupDisplay],
  providers: [Action],
  template: '<app-backup-display [codes]="[]" />',
})
class ActionOwner {
  readonly action = inject(Action);
}

it('distinguishes network failures from server unavailability without exposing internal details', () => {
  const internal = { error: 'synthetic_internal_error', message: 'synthetic private detail' };
  const network = errorMessage(new HttpErrorResponse({ status: 0, error: internal }));

  expect(network).toBe('We couldn’t connect to the sign-in service. Check your connection and try again.');

  for (const status of [500, 502, 503, 504]) {
    expect(errorMessage(new HttpErrorResponse({ status, error: internal }))).toBe(
      'Sign-in is temporarily unavailable. Try again later.',
    );
  }

  expect(errorMessage(new Error('authentication_unavailable'))).toBe(
    'Sign-in is temporarily unavailable. Try again later.',
  );
});

beforeEach(() => {
  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: Session, useValue: { full: () => true } }],
  });
});

it('isolates pending actions between screen instances and nested controls', async () => {
  const first = TestBed.createComponent(ActionOwner);
  const second = TestBed.createComponent(ActionOwner);

  await Promise.all([first.whenStable(), second.whenStable()]);

  const action = first.componentInstance.action;
  const other = second.componentInstance.action;
  const child = first.debugElement.query(By.directive(BackupDisplay)).injector.get(Action);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const work = action.run(() => gate, { name: 'passkey' });

  expect(action.busy()).toBe(true);
  expect(action.pending()).toBe('passkey');
  expect(other.busy()).toBe(false);
  expect(child.busy()).toBe(false);
  const duplicate = vi.fn();

  await action.run(duplicate, { name: 'retry' });

  expect(duplicate).not.toHaveBeenCalled();
  expect(action.pending()).toBe('passkey');
  child.setNotice('Synthetic child notice');
  expect(action.notice()).toBe('');
  release();

  await work;

  expect(action.busy()).toBe(false);
  expect(action.pending()).toBeNull();
  expect(child.notice()).toBe('Synthetic child notice');
});

it('runs the first opted-in action once after the owner renders', async () => {
  const fixture = TestBed.createComponent(ActionOwner);
  const action = fixture.componentInstance.action;
  const first = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const duplicate = vi.fn();
  const options = { name: 'logout', queueBeforeReady: true };

  expect(action.busy()).toBe(true);

  const completion = action.run(first, options);

  await action.run(duplicate, options);

  expect(first).not.toHaveBeenCalled();

  await fixture.whenStable();

  await completion;

  expect(first).toHaveBeenCalledTimes(1);
  expect(duplicate).not.toHaveBeenCalled();
});

it('still drops an action that did not opt in before the owner renders', async () => {
  const fixture = TestBed.createComponent(ActionOwner);
  const work = vi.fn();

  await fixture.componentInstance.action.run(work);

  await fixture.whenStable();

  expect(work).not.toHaveBeenCalled();
});

it('drops queued work when its owner is destroyed', async () => {
  const fixture = TestBed.createComponent(ActionOwner);
  const work = vi.fn();
  const options = { name: 'logout', queueBeforeReady: true };
  const completion = fixture.componentInstance.action.run(work, options);

  fixture.destroy();

  await completion;

  expect(work).not.toHaveBeenCalled();
});

it('drops queued work when its signal is aborted before rendering', async () => {
  const fixture = TestBed.createComponent(ActionOwner);
  const controller = new AbortController();
  const work = vi.fn();
  const options = { signal: controller.signal, queueBeforeReady: true };
  const completion = fixture.componentInstance.action.run(work, options);

  controller.abort();

  await fixture.whenStable();

  await completion;

  expect(work).not.toHaveBeenCalled();
});

it('does not queue work on the server', async () => {
  TestBed.overrideProvider(PLATFORM_ID, { useValue: 'server' });

  const fixture = TestBed.createComponent(ActionOwner);
  const work = vi.fn();
  const options = { name: 'logout', queueBeforeReady: true };

  await fixture.componentInstance.action.run(work, options);

  expect(work).not.toHaveBeenCalled();
});

it('reports errors from queued work through the existing feedback', async () => {
  const fixture = TestBed.createComponent(ActionOwner);
  const action = fixture.componentInstance.action;
  const options = { name: 'logout', queueBeforeReady: true };
  const completion = action.run(async () => {
    throw new Error('synthetic-failure');
  }, options);

  await fixture.whenStable();

  await completion;

  expect(action.error()).toBe("That didn't work. Try again or sign in another way.");
  expect(action.errorFocus()).toBe(1);
  expect(action.busy()).toBe(false);
});

it('ignores late failures and external callbacks after the owning screen is destroyed', async () => {
  const fixture = TestBed.createComponent(ActionOwner);

  await fixture.whenStable();

  const action = fixture.componentInstance.action;
  let fail!: (error: Error) => void;
  const gate = new Promise<void>((_resolve, reject) => {
    fail = reject;
  });
  const work = action.run(() => gate, { name: 'passkey' });

  fixture.destroy();
  action.setNotice('Synthetic stale notice');
  action.setError('Synthetic stale error');
  fail(new Error('synthetic-failure'));

  await work;

  expect(action.error()).toBe('');
  expect(action.notice()).toBe('');
  expect(action.errorFocus()).toBe(0);
});
