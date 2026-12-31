import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { DocumentWork } from '@nive/web-angular/shared/document-work';

import { PaymentReminders, type PaymentReminder } from '../../../../notifications/payment-reminders';
import { PushPreferences } from '../../../../notifications/push-preferences';

import { DebtReminder } from './debt-reminder';

const closePreferences = () => undefined;
const openPreferences = () => closePreferences;

const reference = '14ce4e48-c806-4ccf-8228-527d8aeb4b54';

async function setup(id: string, enabled: boolean, reminders: Partial<PaymentReminder>[] = [], connected = true) {
  const list = vi.fn().mockResolvedValue(reminders);
  const remove = vi.fn().mockResolvedValue(undefined);
  const save = vi.fn();
  const review = vi.fn();
  const push = {
    paymentReminders: signal(enabled),
    statusKnown: signal(true),
    connected: signal(connected),
    support: signal('available'),
    handheld: signal(false),
    permission: signal<NotificationPermission>('granted'),
    on: signal(true),
    ready: signal(true),
    busy: signal(false),
    error: signal(false),
    open: openPreferences,
    toggle: vi.fn().mockResolvedValue(undefined),
  };

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: PaymentReminders,
        useValue: { list, remove, save, review, noticeVersion: signal(0) },
      },
      {
        provide: PushPreferences,
        useValue: push,
      },
    ],
  });

  const fixture = TestBed.createComponent(DebtReminder);

  fixture.componentRef.setInput('reference', id);
  fixture.componentRef.setInput('payment-day', 12);
  fixture.detectChanges();

  await fixture.whenStable();

  fixture.detectChanges();

  return { element: fixture.nativeElement as HTMLElement, fixture, list, remove, save, review, push };
}

it('loads a schedule for a canonical v4 debt and offers to create a reminder', async () => {
  const { element, list } = await setup(reference, true);

  expect(list).toHaveBeenCalledOnce();
  expect(element.querySelector('button')?.textContent).toContain('Remind me about this payment');
});

it('defers app updates while a draft is open and releases it on cancel or departure', async () => {
  const { element, fixture } = await setup(reference, true);
  const work = TestBed.inject(DocumentWork);

  expect(work.inProgress()).toBe(false);

  element.querySelector('button')?.click();
  fixture.detectChanges();
  expect(work.inProgress()).toBe(true);

  element.querySelector<HTMLButtonElement>('form button[type="button"]')?.click();
  fixture.detectChanges();
  expect(work.inProgress()).toBe(false);

  element.querySelector('button')?.click();
  fixture.destroy();
  expect(work.inProgress()).toBe(false);
});

it.each([
  { handheld: true, device: 'your phone' },
  { handheld: false, device: 'this device' },
])('explains when $device will ask for permission', async ({ handheld, device }) => {
  const { element, fixture, push } = await setup(reference, true);
  const intro = `We’ll remind you on ${device} so you don’t miss the payment.`;
  const prompt = `When you save, ${device} will ask to allow notifications.`;

  push.handheld.set(handheld);
  push.on.set(false);
  push.permission.set('default');
  fixture.detectChanges();

  expect(element.textContent).toContain(intro);
  expect(element.textContent).not.toContain(prompt);

  element.querySelector('button')?.click();
  fixture.detectChanges();

  expect(element.textContent).not.toContain(intro);
  expect(element.textContent).toContain(prompt);
  expect(push.toggle).not.toHaveBeenCalled();

  push.permission.set('granted');
  fixture.detectChanges();

  expect(element.textContent).not.toContain(prompt);
});

it('offers to enable notifications for a saved reminder and allows retry after a failure', async () => {
  const { element, fixture, push } = await setup(reference, true, [
    { reference, repeat: 'monthly', originalDay: 13, nextSendAt: '2099-03-13T09:00:00Z', timeZone: 'UTC' },
  ]);

  push.on.set(false);
  push.toggle
    .mockImplementationOnce(async () => push.error.set(true))
    .mockImplementationOnce(async () => {
      push.error.set(false);
      push.on.set(true);
    });

  fixture.detectChanges();

  expect(element.textContent).toContain('Every month on day 13');
  expect(element.textContent).toContain('Next reminder');
  expect(element.querySelector('[aria-label="Change reminder"]')?.textContent?.trim()).toBe('Change');
  expect(element.querySelector('[aria-label="Remove reminder"]')?.textContent?.trim()).toBe('Remove');
  expect(element.textContent).toContain('This device won’t get reminders until you turn on notifications.');

  const enable = [...element.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Turn on notifications',
  );

  expect(enable).toBeDefined();
  expect(push.toggle).not.toHaveBeenCalled();

  enable?.click();

  await fixture.whenStable();

  fixture.detectChanges();

  expect(push.toggle).toHaveBeenCalledExactlyOnceWith(true);
  expect(element.textContent).toContain('We couldn’t update notifications. Try again.');

  enable?.click();

  await fixture.whenStable();

  fixture.detectChanges();

  expect(push.toggle).toHaveBeenCalledTimes(2);
  expect(element.contains(enable ?? null)).toBe(false);
  expect(element.textContent).not.toContain('We couldn’t update notifications. Try again.');
});

it('explains that reminders are unavailable for a non-v4 debt without requesting its schedule', async () => {
  const { element, list } = await setup('14ce4e48-c806-5ccf-8228-527d8aeb4b54', true);

  expect(list).not.toHaveBeenCalled();
  expect(element.textContent).toContain('Reminders aren’t available for this debt.');
  expect(element.querySelector('button')).toBeNull();
});

it('only offers to remove an existing reminder when delivery is turned off', async () => {
  const { element, fixture, remove } = await setup(reference, false, [{ reference }]);
  const [button] = element.querySelectorAll('button');

  expect(button.textContent).toContain('Remove reminder');
  button.click();

  await fixture.whenStable();

  fixture.detectChanges();
  expect(remove).toHaveBeenCalledWith(reference);
  expect(element.querySelector('button')).toBeNull();
});

it('requests permission from the submit gesture and saves the chosen schedule even if permission is denied', async () => {
  const { element, fixture, push, save } = await setup(reference, true);

  push.on.set(false);
  push.permission.set('default');
  push.toggle.mockImplementationOnce(async () => push.permission.set('denied'));
  save.mockResolvedValue({ reference, repeat: 'none', nextSendAt: '2099-03-31T10:15:00Z', timeZone: 'UTC' });
  fixture.detectChanges();

  element.querySelector('button')?.click();
  fixture.detectChanges();

  const form = element.querySelector<HTMLFormElement>('form')!;

  form.querySelector<HTMLInputElement>('input[name="day"]')!.value = '2099-03-31';
  form.querySelector<HTMLInputElement>('input[name="time"]')!.value = '10:15';
  form.querySelector<HTMLSelectElement>('select[name="repeat"]')!.value = 'none';
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

  expect(push.toggle).toHaveBeenCalledExactlyOnceWith(true);
  expect(save).not.toHaveBeenCalled();

  await fixture.whenStable();

  fixture.detectChanges();

  expect(save).toHaveBeenCalledExactlyOnceWith(reference, {
    localDate: '2099-03-31',
    localTime: '10:15',
    repeat: 'none',
    timeZone: expect.any(String),
  });

  expect(element.querySelector('form')).toBeNull();
  expect(element.textContent).toContain('Your browser blocked Nive notifications.');
  expect(element.querySelector('[aria-label="Change reminder"]')).not.toBeNull();
});

it.each([
  ['payment_reminder_past', 'Choose a date and time in the future.'],
  ['payment_reminder_limit', 'Remove another reminder before adding this one.'],
  ['unexpected', 'We couldn’t update your reminder. Try again.'],
])('keeps the editor open and describes %s after a failed save', async (code, message) => {
  const { element, fixture, save } = await setup(reference, true);

  save.mockRejectedValue(new HttpErrorResponse({ status: 400, error: { error: code } }));
  element.querySelector('button')?.click();
  fixture.detectChanges();

  element.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

  await fixture.whenStable();

  fixture.detectChanges();

  expect(save).toHaveBeenCalledOnce();
  expect(element.querySelector('[role="alert"]')?.textContent).toContain(message);
  expect(element.querySelector('form')).not.toBeNull();
});

it.each([
  ['tomorrow', 'Remind me tomorrow', 'Your reminder is set for tomorrow.'],
  ['paid', 'I paid it', 'We updated your reminder. No movement was recorded.'],
])('clears pending review and confirms the %s action', async (action, label, message) => {
  const reminder = { reference, repeat: 'monthly' as const, awaitingReview: true };
  const { element, fixture, review } = await setup(reference, true, [reminder]);
  const button = [...element.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label);

  review.mockResolvedValue({ ...reminder, awaitingReview: false });
  expect(button).toBeDefined();
  button?.click();

  await fixture.whenStable();

  fixture.detectChanges();

  expect(review).toHaveBeenCalledExactlyOnceWith(reference, action);
  expect(element.querySelector('[role="status"]')?.textContent).toContain(message);
  expect(element.contains(button ?? null)).toBe(false);
});

it('offers retry after a failed reload on reconnecting', async () => {
  const { element, fixture, list, push } = await setup(reference, true, [], false);

  expect(element.textContent).toContain('Connect to the internet to manage your reminder.');
  expect(list).not.toHaveBeenCalled();

  list.mockRejectedValueOnce(new Error('synthetic request failure'));
  push.connected.set(true);
  fixture.detectChanges();

  await fixture.whenStable();

  fixture.detectChanges();

  expect(element.querySelector('[role="alert"]')?.textContent).toContain('We couldn’t open your reminder.');

  element.querySelector('button')?.click();

  await fixture.whenStable();

  fixture.detectChanges();

  expect(list).toHaveBeenCalledTimes(2);
  expect(element.querySelector('[role="alert"]')).toBeNull();
  expect(element.querySelector('button')?.textContent).toContain('Remind me about this payment');
});
