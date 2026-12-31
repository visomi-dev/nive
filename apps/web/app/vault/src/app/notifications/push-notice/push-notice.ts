import { APP_BASE_HREF, DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, afterNextRender, effect, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { Button, Card, Link } from '@nive/web-angular/ui';

import { isPaymentReference, paymentDetailPath, paymentNoticeText } from '../payment-notice';
import { PaymentReminders } from '../payment-reminders';

type Notice =
  | { kind: 'job-finished' | 'job-waiting'; job: string; reference?: never }
  | { kind: 'test' | 'generic'; job?: never; reference?: never }
  | { kind: 'payment'; reference: string; job?: never };

const jobId = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function readJobId(job: unknown): string | undefined {
  return typeof job === 'string' && job.length === 36 && jobId.test(job) ? job.toLowerCase() : undefined;
}

export function readAppOpen(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return undefined;
  }

  const { type, job } = data as Record<string, unknown>;

  return type === 'nive:open' && Object.keys(data).length === 2 ? readJobId(job) : undefined;
}

export function readAppNotice(data: unknown): Notice | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return undefined;
  }

  const { type, kind, job, reference } = data as Record<string, unknown>;
  const fields = Object.keys(data).length;

  if (type === 'nive:notice') {
    if (fields === 2 && (kind === 'test' || kind === 'generic')) {
      return { kind };
    }

    const id = readJobId(job);

    if (fields === 3 && (kind === 'job-finished' || kind === 'job-waiting') && id) {
      return { kind, job: id };
    }

    if (fields === 3 && kind === 'payment' && isPaymentReference(reference)) {
      return { kind, reference };
    }
  }

  return undefined;
}

export function readPaymentOpen(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2) {
    return undefined;
  }

  const { type, reference } = data as Record<string, unknown>;

  return type === 'nive:open-payment' && isPaymentReference(reference) ? reference : undefined;
}

@Component({
  selector: 'app-push-notice',
  imports: [Button, Card, Link, RouterLink],
  templateUrl: './push-notice.html',
  styleUrl: './push-notice.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PushNotice {
  private readonly document = inject(DOCUMENT);
  private readonly session = inject(Session);
  private readonly destroy = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly reminders = inject(PaymentReminders);
  private readonly base = inject(APP_BASE_HREF, { optional: true }) ?? '/app/en/';

  protected readonly notice = signal<Notice | undefined>(undefined);

  protected readonly paymentNoticeText = paymentNoticeText;
  protected readonly paymentDetailPath = paymentDetailPath;

  private readonly start = afterNextRender(() => {
    const view = this.document.defaultView;
    const workers = view?.navigator.serviceWorker;

    if (!view || !workers) {
      return;
    }

    const expected = new URL(`${this.base}app-shell-worker.js`, view.location.origin).href;
    const receive = (event: MessageEvent<unknown>) => {
      const source = workers.controller;

      if (!source || event.source !== source || source.scriptURL !== expected) {
        return;
      }

      const notice = readAppNotice(event.data);

      if (notice) {
        if (notice.kind === 'payment' && this.session.full()) {
          this.reminders.noticeReceived();
        }

        this.notice.set(this.session.full() ? notice : { kind: 'generic' });

        return;
      }

      const job = readAppOpen(event.data);
      const reference = readPaymentOpen(event.data);
      const [reply] = event.ports;

      const canOpenJob = job && this.session.full();

      if (!reply || event.ports.length !== 1 || (!reference && !canOpenJob)) {
        return;
      }

      this.notice.set(undefined);

      if (reference) {
        this.reminders.noticeReceived();
      }

      const navigation = reference
        ? this.router.navigate([paymentDetailPath], { fragment: reference })
        : this.router.navigate(['/assistant/jobs', job]);

      void navigation.catch(() => undefined);
      // Acknowledge the handoff before route guards or lazy loading can delay navigation.
      reply.postMessage(true);
      reply.close();
    };

    workers.addEventListener('message', receive);
    this.destroy.onDestroy(() => workers.removeEventListener('message', receive));
  });

  private readonly clearOnSessionChange = effect(() => {
    this.session.operationVersion();
    this.notice.set(undefined);
  });
}
