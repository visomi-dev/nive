import { setTimeout as delay } from 'node:timers/promises';

import { notificationSchema, type Database } from '@visomi-stack/backend-db';
import { and, asc, eq, lte, sql } from 'drizzle-orm';

import type { WebPushConfig } from './config';
import { monthlyPaymentWithinWindow, nextMonthlyPayment, paymentZone, withinPaymentWindow } from './payment-schedule';
import { PushDelivery } from './push-delivery';

const { paymentReminders: reminders } = notificationSchema;
const batchSize = 12;
// Reserve time for database work and resource closure within the worker's 15-second stop deadline.
const deliveryBudgetMs = 11_000;
const minimumClaimBudgetMs = 7_000;
const retryWaits = [250, 500];

type ObserveDelivery = (deliver: () => Promise<void>) => Promise<void>;
type DeliveryOptions = { observeDelivery?: ObserveDelivery; canClaim?: () => boolean };

async function claimDue(database: Database, now: Date, mayClaim: () => boolean) {
  return database.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = '1500ms'`);

    if (!mayClaim()) {
      return;
    }

    const [row] = await tx
      .select()
      .from(reminders)
      .where(lte(reminders.nextSendAt, now))
      .orderBy(asc(reminders.nextSendAt))
      .limit(1)
      .for('update', { skipLocked: true });

    if (!row?.nextSendAt || !mayClaim()) {
      return;
    }

    let send = withinPaymentWindow(row.nextSendAt, now);
    const filter = and(eq(reminders.userId, row.userId), eq(reminders.reference, row.reference));

    if (row.repeat === 'monthly') {
      const zone = paymentZone(row.timeZone);
      const schedule = nextMonthlyPayment(row, now, zone);

      send ||= monthlyPaymentWithinWindow(row, now, zone);

      await tx
        .update(reminders)
        .set({ ...schedule, claimedAt: send ? now : null })
        .where(filter);
    } else if (send) {
      await tx.update(reminders).set({ nextSendAt: null, claimedAt: now }).where(filter);
    } else {
      await tx.delete(reminders).where(filter);
    }

    return { userId: row.userId, reference: row.reference, send };
  });
}

async function deliverPayment(
  config: WebPushConfig,
  push: PushDelivery,
  { userId, reference }: { userId: string; reference: string },
  signal: AbortSignal,
): Promise<void> {
  const notice = { v: 1, kind: 'payment', reference } as const;

  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const outcome = await push.deliver(config, notice, userId, undefined, signal);

    if (!outcome.failed) {
      return;
    }

    const wait = retryWaits.at(attempt);

    if (outcome.sent || wait === undefined) {
      throw new Error('payment_reminder_delivery_failed');
    }

    await delay(wait, undefined, { signal });
  }
}

export async function sendDuePaymentReminders(
  database: Database,
  config: WebPushConfig,
  push: PushDelivery,
  signal: AbortSignal,
  { observeDelivery, canClaim = () => true }: DeliveryOptions = {},
): Promise<void> {
  const mayClaim = () => !signal.aborted && canClaim();

  for (let processed = 0; processed < batchSize && mayClaim(); processed++) {
    const claim = await claimDue(database, new Date(), mayClaim);

    if (!claim) {
      return;
    }

    if (claim.send) {
      const deliver = () => deliverPayment(config, push, claim, signal);

      // Once this occurrence finishes, continue with the batch if claims are still enabled.
      await (observeDelivery ? observeDelivery(deliver) : deliver()).catch(() => undefined);
    }
  }
}

export function startPaymentReminderSender(
  database: Database,
  config: WebPushConfig,
  reportFailure: () => void,
  observeDelivery: ObserveDelivery,
): () => Promise<void> {
  const push = new PushDelivery(database);
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;

  const poll = () => {
    const signal = AbortSignal.timeout(deliveryBudgetMs);
    const claimUntil = performance.now() + deliveryBudgetMs - minimumClaimBudgetMs;
    const canClaim = () => !stopping && performance.now() < claimUntil;

    active = sendDuePaymentReminders(database, config, push, signal, { observeDelivery, canClaim })
      .catch(reportFailure)
      .finally(() => {
        if (!stopping) {
          timer = setTimeout(poll, 30_000);
        }
      });
  };

  poll();

  return async () => {
    stopping = true;
    clearTimeout(timer);

    await active;
  };
}
