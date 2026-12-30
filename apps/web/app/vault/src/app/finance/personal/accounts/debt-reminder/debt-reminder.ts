import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  LOCALE_ID,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { localCalendarDate } from '@nive/finance';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { DocumentWork } from '@nive/web-angular/shared/document-work';
import { Button, Card, Field, Heading, Input, Link, Select, Text } from '@nive/web-angular/ui';

import { isPaymentReference, paymentNoticeText } from '../../../../notifications/payment-notice';
import {
  PaymentReminders,
  type PaymentReminder,
  type PaymentSchedule,
} from '../../../../notifications/payment-reminders';
import { PushGuidance } from '../../../../notifications/push-guidance/push-guidance';
import { PushPreferences } from '../../../../notifications/push-preferences';

function suggestedDate(paymentDay: number, now: Date): string {
  const year = now.getFullYear();
  const month = now.getMonth();
  const payment = (offset: number) => {
    const lastDay = new Date(year, month + offset + 1, 0).getDate();

    return new Date(year, month + offset, Math.min(paymentDay, lastDay));
  };
  const due = payment(0).getDate() >= now.getDate() ? payment(0) : payment(1);

  due.setDate(due.getDate() - 2);
  const earliest = new Date(year, month, now.getDate(), 9);

  if (earliest <= now) {
    earliest.setDate(earliest.getDate() + 1);
  }

  return localCalendarDate(due < earliest ? earliest : due);
}

@Component({
  selector: 'app-debt-reminder',
  imports: [ActionRow, Button, Card, Field, Heading, Input, Link, PushGuidance, RouterLink, Select, Text],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  templateUrl: './debt-reminder.html',
})
export class DebtReminder {
  private readonly reminders = inject(PaymentReminders);
  private readonly destroy = inject(DestroyRef);
  private readonly locale = inject(LOCALE_ID);
  private readonly documentWork = inject(DocumentWork);

  private readonly focus = signal<'title' | 'date' | null>(null);

  private readonly title = viewChild<ElementRef<HTMLHeadingElement>>('title');
  private readonly dateInput = viewChild<ElementRef<HTMLInputElement>>('dateInput');

  private loadVersion = 0;

  protected readonly push = inject(PushPreferences);

  protected readonly editor = signal<PaymentSchedule | null>(null);
  protected readonly reminder = signal<PaymentReminder | null | undefined>(undefined);
  protected readonly busy = signal(false);
  protected readonly failure = signal('');
  protected readonly confirmation = signal<'paid' | 'tomorrow' | null>(null);

  readonly reference = input.required<string>();
  protected readonly eligible = computed(() => isPaymentReference(this.reference()));
  protected readonly needsRegistration = computed(
    () => this.push.support() === 'available' && this.push.permission() !== 'denied' && !this.push.on(),
  );
  protected readonly summary = computed(() => {
    const reminder = this.reminder();

    if (!reminder?.nextSendAt) {
      return null;
    }

    return new Intl.DateTimeFormat(this.locale, {
      timeZone: reminder.timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(reminder.nextSendAt));
  });

  protected readonly noticeText = paymentNoticeText;

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly paymentDay = input.required<number>({ alias: 'payment-day' });

  protected edit(): void {
    const current = this.reminder();

    this.failure.set('');
    this.confirmation.set(null);
    this.editor.set({
      localDate: current?.nextSendAt ? current.localDate : suggestedDate(this.paymentDay(), new Date()),
      localTime: current?.localTime ?? '09:00',
      repeat: current?.repeat ?? 'monthly',
      timeZone: current?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    });

    this.focus.set('date');
  }

  protected closeEditor(): void {
    this.editor.set(null);
    this.focus.set('title');
  }

  protected async enableNotifications(): Promise<void> {
    await this.push.toggle(true);

    if (!this.destroy.destroyed && this.reminder() && !this.editor() && !this.needsRegistration()) {
      this.focus.set('title');
    }
  }

  protected async save(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();
    const editor = this.editor();

    if (!editor || !this.push.paymentReminders() || (this.needsRegistration() && !this.push.ready())) {
      return;
    }

    const fields = new FormData(form);
    const localDate = String(fields.get('day'));
    const localTime = String(fields.get('time'));
    const repeat = fields.get('repeat') === 'monthly' ? 'monthly' : 'none';

    await this.change(async () => {
      // Keep the permission request in the submit gesture, before the first network await.
      if (this.needsRegistration()) {
        await this.push.toggle(true);
      }

      if (this.destroy.destroyed) {
        return;
      }

      const reminder = await this.reminders.save(this.reference(), {
        localDate,
        localTime,
        timeZone: editor.timeZone,
        repeat,
      });

      this.reminder.set(reminder);
      this.closeEditor();
    });
  }

  protected async remove(): Promise<void> {
    await this.change(async () => {
      await this.reminders.remove(this.reference());

      this.reminder.set(null);
      this.focus.set('title');
    });
  }

  protected async review(action: 'paid' | 'tomorrow'): Promise<void> {
    if (!this.push.paymentReminders()) {
      return;
    }

    await this.change(async () => {
      const reminder = await this.reminders.review(this.reference(), action);

      this.reminder.set(reminder);
      this.confirmation.set(action);
      this.focus.set('title');
    });
  }

  protected async load(reference = this.reference()): Promise<void> {
    const version = ++this.loadVersion;

    this.failure.set('');

    try {
      const reminders = await this.reminders.list();

      if (this.loadVersion === version && !this.destroy.destroyed) {
        this.reminder.set(reminders.find((entry) => entry.reference === reference) ?? null);
      }
    } catch {
      if (this.loadVersion === version && !this.destroy.destroyed) {
        this.failure.set($localize`:@@paymentReminderLoadFailed:We couldn’t open your reminder. Try again.`);
      }
    }
  }

  private async change(action: () => Promise<void>): Promise<void> {
    if (this.busy() || !this.push.connected() || !this.eligible()) {
      return;
    }

    ++this.loadVersion;
    this.busy.set(true);
    this.failure.set('');
    this.confirmation.set(null);

    try {
      await action();
    } catch (error) {
      const code = error instanceof HttpErrorResponse ? error.error?.error : undefined;

      switch (code) {
        case 'payment_reminder_past':
          this.failure.set($localize`:@@paymentReminderPast:Choose a date and time in the future.`);
          break;
        case 'payment_reminder_limit':
          this.failure.set($localize`:@@paymentReminderLimit:Remove another reminder before adding this one.`);
          break;
        default:
          this.failure.set($localize`:@@paymentReminderChangeFailed:We couldn’t update your reminder. Try again.`);
      }
    } finally {
      this.busy.set(false);
    }
  }

  private readonly prepare = afterNextRender(() => {
    this.documentWork.protect(() => this.editor() !== null || this.busy(), this.destroy);
    this.destroy.onDestroy(this.push.open());
  });

  private readonly refresh = effect(() => {
    this.reminders.noticeVersion();

    if (this.push.statusKnown() && this.push.connected() && this.eligible() && !untracked(this.busy)) {
      void this.load(this.reference());
    }
  });

  private readonly focusAfterRender = afterRenderEffect(() => {
    const target = this.focus();

    if (!target) {
      return;
    }

    (target === 'date' ? this.dateInput() : this.title())?.nativeElement.focus();
    this.focus.set(null);
  });
}
