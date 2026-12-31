import { APP_BASE_HREF } from '@angular/common';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';

import { PaymentReminders } from '../payment-reminders';

import { PushNotice, readAppNotice, readAppOpen, readPaymentOpen } from './push-notice';

const type = 'nive:notice';
const job = '7e83fb82-7a96-46df-88ef-fb48382d89ec';

it('accepts only known notice shapes and validates job link identifiers', () => {
  expect(readAppNotice({ type, kind: 'job-finished', job })).toEqual({ kind: 'job-finished', job });
  expect(readAppNotice({ type, kind: 'test' })).toEqual({ kind: 'test' });
  expect(readAppNotice({ type, kind: 'generic' })).toEqual({ kind: 'generic' });

  for (const value of [
    null,
    { type, kind: 'unknown' },
    { type, kind: 'job-waiting' },
    { type, kind: 'job-waiting', job: '../preferences' },
    { type, kind: 'job-waiting', job: `${job}\n` },
    { type, kind: 'test', job },
    { type, kind: 'job-finished', job, text: 'extra' },
  ]) {
    expect(readAppNotice(value)).toBeUndefined();
  }
});

it('accepts only open messages with a valid job identifier', () => {
  expect(readAppOpen({ type: 'nive:open', job: job.toUpperCase() })).toBe(job);

  for (const value of [
    null,
    [job],
    { type, job },
    { type: 'nive:open' },
    { type: 'nive:open', job: '/assistant/jobs/1' },
    { type: 'nive:open', job: `${job}\n` },
    { type: 'nive:open', job, kind: 'job-finished' },
  ]) {
    expect(readAppOpen(value)).toBeUndefined();
  }
});

it('requires a canonical version 4 UUID in payment notices and open messages', () => {
  const reference = '14ce4e48-c806-4ccf-8228-527d8aeb4b54';

  expect(readAppNotice({ type, kind: 'payment', reference })).toEqual({ kind: 'payment', reference });
  expect(readPaymentOpen({ type: 'nive:open-payment', reference })).toBe(reference);

  for (const value of [
    '14ce4e48-c806-5ccf-8228-527d8aeb4b54',
    '14ce4e48-c806-8ccf-8228-527d8aeb4b54',
    reference.toUpperCase(),
    `${reference}\n`,
    '../personal',
  ]) {
    expect(readAppNotice({ type, kind: 'payment', reference: value })).toBeUndefined();
    expect(readPaymentOpen({ type: 'nive:open-payment', reference: value })).toBeUndefined();
  }

  expect(readAppNotice({ type, kind: 'payment', reference, amount: 100 })).toBeUndefined();
  expect(readPaymentOpen({ type: 'nive:open-payment', reference, date: '2099-01-31' })).toBeUndefined();
});

it('keeps signed-out notices generic and acknowledges payment navigation from the active worker', () => {
  const reference = '14ce4e48-c806-4ccf-8228-527d8aeb4b54';
  const full = signal(false);
  const noticeReceived = vi.fn();
  const base = '/app/en/';
  const controller = { scriptURL: new URL(`${base}app-shell-worker.js`, window.location.origin).href };
  const workers = Object.assign(new EventTarget(), { controller });
  const previous = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  const port = { postMessage: vi.fn(), close: vi.fn() };

  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: workers });
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: APP_BASE_HREF, useValue: base },
      { provide: Session, useValue: { full, operationVersion: signal(0) } },
      { provide: PaymentReminders, useValue: { noticeReceived } },
    ],
  });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(PushNotice);
  const element = fixture.nativeElement as HTMLElement;
  const notice = { type, kind: 'payment', reference };
  const open = { type: 'nive:open-payment', reference };
  const receive = (data: unknown, source = controller, ports: (typeof port)[] = []) =>
    workers.dispatchEvent(Object.assign(new Event('message'), { data, source, ports }));

  try {
    fixture.detectChanges();
    receive(notice, { ...controller });
    fixture.detectChanges();

    expect(element.querySelector('button')).toBeNull();

    receive(notice);
    fixture.detectChanges();

    expect(element.textContent).toContain('You have a new notification.');
    expect(element.querySelector('a')).toBeNull();
    expect(noticeReceived).not.toHaveBeenCalled();

    full.set(true);
    receive(notice);
    fixture.detectChanges();

    expect(element.textContent).toContain('You have a payment to review.');
    expect(element.querySelector('a')?.getAttribute('href')).toContain(`/personal/debts/detail#${reference}`);
    expect(noticeReceived).toHaveBeenCalledOnce();

    receive(open);
    expect(navigate).not.toHaveBeenCalled();

    receive(open, controller, [port]);
    fixture.detectChanges();

    expect(navigate).toHaveBeenCalledExactlyOnceWith(['/personal/debts/detail'], { fragment: reference });
    expect(noticeReceived).toHaveBeenCalledTimes(2);
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith(true);
    expect(port.close).toHaveBeenCalledOnce();
    expect(element.querySelector('a')).toBeNull();
  } finally {
    fixture.destroy();

    if (previous) {
      Object.defineProperty(navigator, 'serviceWorker', previous);
    } else {
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  }
});
