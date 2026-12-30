import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Session } from '@nive/web-angular/auth/session/session';

import { PaymentReminders } from './payment-reminders';

const api = '/api/notifications/payment-reminders';
const reference = '14ce4e48-c806-4ccf-8228-527d8aeb4b54';
const other = '22222222-2222-4222-8222-222222222222';
const unmatched = '33333333-3333-4333-8333-333333333333';
const schedule = { localDate: '2099-03-31', localTime: '09:00', timeZone: 'UTC', repeat: 'monthly' } as const;
const reminder = { ...schedule, reference, originalDay: 31, nextSendAt: '2099-03-31T09:00:00Z', awaitingReview: true };

function setup() {
  const full = signal(true);
  const session = new AbortController();

  TestBed.configureTestingModule({
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: Session, useValue: { full, cancellation: () => session.signal } },
    ],
  });

  return { service: TestBed.inject(PaymentReminders), http: TestBed.inject(HttpTestingController), session, full };
}

afterEach(() => TestBed.inject(HttpTestingController).verify());

it('submits only the schedule and handles both review actions and a one-time dismissal', async () => {
  const { service, http } = setup();
  const saved = service.save(reference, schedule);
  const put = http.expectOne({ method: 'PUT', url: `${api}/${reference}` });

  expect(put.request.body).toEqual(schedule);
  put.flush(reminder);

  await expect(saved).resolves.toEqual(reminder);

  const postponed = service.review(reference, 'tomorrow');
  const tomorrow = http.expectOne({ method: 'POST', url: `${api}/${reference}/tomorrow` });
  const next = { ...reminder, nextSendAt: '2099-04-01T09:00:00Z', awaitingReview: false };

  expect(tomorrow.request.body).toEqual({});
  tomorrow.flush(next);

  await expect(postponed).resolves.toEqual(next);

  const dismissed = service.review(reference, 'paid');

  http.expectOne({ method: 'POST', url: `${api}/${reference}/paid` }).flush(null, {
    status: 204,
    statusText: 'No Content',
  });

  await expect(dismissed).resolves.toBeNull();

  service.noticeReceived();
  expect(service.noticeVersion()).toBe(1);
});

it('rejects invalid references and cancels requests when the session ends', async () => {
  const { service, http, session, full } = setup();

  await expect(service.save(reference.toUpperCase(), schedule)).rejects.toThrow('payment_reminder_reference_invalid');

  full.set(false);

  await expect(service.list()).rejects.toThrow('payment_reminder_session_changed');

  http.expectNone(api);
  full.set(true);

  const pending = service.list();
  const rejected = expect(pending).rejects.toMatchObject({ name: 'EmptyError' });
  const list = http.expectOne({ method: 'GET', url: api });

  session.abort();

  await rejected;

  expect(list.cancelled).toBe(true);

  await expect(service.remove(reference)).rejects.toThrow('payment_reminder_session_changed');

  http.expectNone(`${api}/${reference}`);
});

it('deletes only matching schedules and continues after one deletion fails', async () => {
  const { service, http } = setup();
  const removing = service.removeScheduled(new Set([reference, other]));

  http.expectOne({ method: 'GET', url: api }).flush([reminder, { reference: unmatched }, { reference: other }]);

  await vi.waitFor(() => {
    http.expectOne({ method: 'DELETE', url: `${api}/${reference}` }).flush(null, {
      status: 503,
      statusText: 'Service Unavailable',
    });
  });

  await vi.waitFor(() => {
    http.expectOne({ method: 'DELETE', url: `${api}/${other}` }).flush(null, {
      status: 204,
      statusText: 'No Content',
    });
  });

  await expect(removing).resolves.toBeUndefined();

  http.expectNone(`${api}/${unmatched}`);
});

it('stops debt cleanup after losing the session, even when other schedules matched', async () => {
  const { service, http, session } = setup();
  const removing = service.removeScheduled(new Set([reference, other]));

  http.expectOne({ method: 'GET', url: api }).flush([reminder, { reference: other }]);

  const first = await vi.waitFor(() => http.expectOne({ method: 'DELETE', url: `${api}/${reference}` }));

  session.abort();

  await expect(removing).resolves.toBeUndefined();

  expect(first.cancelled).toBe(true);
  http.expectNone(`${api}/${other}`);
});
