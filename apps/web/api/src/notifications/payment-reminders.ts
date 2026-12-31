import {
  nextMonthlyPayment,
  paymentInstant,
  paymentLocalDate,
  paymentTomorrow,
  paymentZone,
} from '@nive/backend-notifications';
import { notificationSchema, type Database } from '@visomi-stack/backend-db';
import { paymentReminderLimit, type PaymentSchedule } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, count, eq } from 'drizzle-orm';

import { lockIdentity, type Principal, type Transaction } from '../auth/shared/identity';

const { paymentReminders: reminders } = notificationSchema;

type Reminder = typeof reminders.$inferSelect;

function ownerReminder(userId: string, reference: string) {
  return and(eq(reminders.userId, userId), eq(reminders.reference, reference));
}

function view(row: Reminder) {
  return {
    reference: row.reference,
    localDate: row.localDate,
    localTime: row.localTime.slice(0, 5),
    timeZone: row.timeZone,
    repeat: row.repeat,
    originalDay: row.originalDay,
    nextSendAt: row.nextSendAt?.toISOString() ?? null,
    awaitingReview: row.claimedAt !== null,
  };
}

export class PaymentReminders {
  constructor(private readonly database: Database) {}

  withOwner<T>(sessionId: string, actor: Principal, work: (tx: Transaction) => Promise<T>) {
    return this.database.transaction(async (tx) => {
      // The identity lock serializes creates and account closing, including the empty-list case.
      await lockIdentity(tx, sessionId, actor);

      return work(tx);
    });
  }

  async list(userId: string, db: Pick<Database, 'select'> = this.database) {
    const rows = await db.select().from(reminders).where(eq(reminders.userId, userId));

    return rows.map(view);
  }

  async save(tx: Transaction, userId: string, reference: string, schedule: PaymentSchedule) {
    const nextSendAt = paymentInstant(schedule.localDate, schedule.localTime, paymentZone(schedule.timeZone));

    if (nextSendAt.getTime() <= Date.now()) {
      throw new HttpError(400, 'payment_reminder_past');
    }

    const [current] = await tx.select().from(reminders).where(ownerReminder(userId, reference)).for('update');

    if (!current) {
      const [total] = await tx.select({ count: count() }).from(reminders).where(eq(reminders.userId, userId));

      if (total.count >= paymentReminderLimit) {
        throw new HttpError(409, 'payment_reminder_limit');
      }
    }

    const originalDay =
      schedule.repeat === 'monthly' && current?.repeat === 'monthly' && current.localDate === schedule.localDate
        ? current.originalDay
        : Number(schedule.localDate.slice(-2));
    const values = { ...schedule, originalDay, nextSendAt, claimedAt: null };
    const [row] = await tx
      .insert(reminders)
      .values({ ...values, userId, reference })
      .onConflictDoUpdate({ target: [reminders.userId, reminders.reference], set: values })
      .returning();

    return view(row);
  }

  async remove(tx: Transaction, userId: string, reference: string): Promise<void> {
    await tx.delete(reminders).where(ownerReminder(userId, reference));
  }

  async action(tx: Transaction, userId: string, reference: string, action: 'paid' | 'tomorrow') {
    const filter = ownerReminder(userId, reference);
    const [row] = await tx.select().from(reminders).where(filter).for('update');

    if (!row) {
      throw new HttpError(404, 'payment_reminder_missing');
    }

    if (!row.claimedAt) {
      return { reminder: view(row), reviewed: false };
    }

    if (action === 'paid' && row.repeat === 'none') {
      await tx.delete(reminders).where(filter);

      return { reminder: null, reviewed: true };
    }

    const zone = paymentZone(row.timeZone);
    const now = new Date();
    const tomorrow = paymentTomorrow(paymentLocalDate(zone, now));
    const values =
      action === 'paid'
        ? nextMonthlyPayment(row, now, zone)
        : {
            localDate: row.repeat === 'monthly' ? row.localDate : tomorrow,
            nextSendAt: paymentInstant(tomorrow, row.localTime, zone),
          };
    const [updated] = await tx
      .update(reminders)
      .set({ ...values, claimedAt: null })
      .where(filter)
      .returning();

    return { reminder: view(updated), reviewed: true };
  }
}
