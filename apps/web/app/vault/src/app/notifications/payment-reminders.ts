import { HttpClient } from '@angular/common/http';
import { Service, inject, signal } from '@angular/core';
import { Session } from '@nive/web-angular/auth/session/session';
import { firstValueFrom, fromEvent, takeUntil, type Observable } from 'rxjs';

import { isPaymentReference } from './payment-notice';

const endpoint = '/api/notifications/payment-reminders';
const options = { timeout: 8000, transferCache: false } as const;

export type PaymentSchedule = {
  localDate: string;
  localTime: string;
  timeZone: string;
  repeat: 'none' | 'monthly';
};

export type PaymentReminder = PaymentSchedule & {
  reference: string;
  originalDay: number;
  nextSendAt: string | null;
  awaitingReview: boolean;
};

@Service()
export class PaymentReminders {
  private readonly http = inject(HttpClient);
  private readonly session = inject(Session);

  private readonly revision = signal(0);

  readonly noticeVersion = this.revision.asReadonly();

  noticeReceived(): void {
    this.revision.update((version) => version + 1);
  }

  async list(): Promise<PaymentReminder[]> {
    return this.request(this.http.get<PaymentReminder[]>(endpoint, options));
  }

  async save(reference: string, schedule: PaymentSchedule): Promise<PaymentReminder> {
    return this.request(this.http.put<PaymentReminder>(this.url(reference), schedule, options));
  }

  async remove(reference: string): Promise<void> {
    await this.request(this.http.delete(this.url(reference), options));
  }

  async removeScheduled(references: ReadonlySet<string>): Promise<void> {
    const session = this.session.cancellation();
    const reminders = await this.list();

    for (const { reference } of reminders) {
      if (session.aborted) {
        return;
      }

      if (references.has(reference)) {
        await this.remove(reference).catch(() => undefined);
      }
    }
  }

  async review(reference: string, action: 'paid' | 'tomorrow'): Promise<PaymentReminder | null> {
    return this.request(this.http.post<PaymentReminder | null>(`${this.url(reference)}/${action}`, {}, options));
  }

  private url(reference: string): string {
    if (!isPaymentReference(reference)) {
      throw new Error('payment_reminder_reference_invalid');
    }

    return `${endpoint}/${reference}`;
  }

  private request<T>(response: Observable<T>): Promise<T> {
    const cancellation = this.session.cancellation();

    if (!this.session.full() || cancellation.aborted) {
      return Promise.reject(new Error('payment_reminder_session_changed'));
    }

    return firstValueFrom(response.pipe(takeUntil(fromEvent(cancellation, 'abort'))));
  }
}
