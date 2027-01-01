import { APP_BASE_HREF, DOCUMENT } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, Service, afterNextRender, computed, effect, inject, signal, untracked } from '@angular/core';
import { Session } from '@nive/web-angular/auth/session/session';
import { DocumentWork } from '@nive/web-angular/shared/document-work';
import { nonLegacyVaultProduct, vaultProductHeader, vaultProductProtocol } from '@visomi-stack/shared-db';
import { firstValueFrom, fromEvent, takeUntil, type Observable } from 'rxjs';

import {
  getPushSubscription,
  isPhoneOrTablet,
  localeRegistration,
  pushSupport,
  subscribePush,
  usesApplicationKey,
  type PushLocale,
  type PushStatus,
  type PushWindow,
} from './browser-push';
import { PushDevice } from './push-device';

const endpoint = '/api/notifications/push';
const requestOptions = {
  timeout: 8000,
  transferCache: false,
  headers: { [vaultProductHeader]: vaultProductProtocol },
} as const;
const paymentCapabilityKey = 'nive:payment-reminders-available';

type PushSession = {
  ownerId: string;
  version: number;
  cancel: AbortSignal;
  reconciled: boolean;
  refreshing?: Promise<void>;
  registration?: ServiceWorkerRegistration;
  local?: PushSubscription | null;
};

@Service()
export class PushPreferences {
  private readonly base = inject(APP_BASE_HREF, { optional: true }) ?? '/app/en/';
  private readonly document = inject(DOCUMENT);
  private readonly http = inject(HttpClient);
  private readonly session = inject(Session);
  private readonly device = inject(PushDevice);
  private readonly destroy = inject(DestroyRef);
  private readonly documentWork = inject(DocumentWork);

  private readonly view = signal<PushWindow | null>(null);
  private readonly online = signal(false);
  private readonly status = signal<PushStatus | null>(null);
  private readonly cachedPaymentCapability = signal(false);
  private readonly currentRegistration = signal(false);
  private readonly enabled = signal(false);
  private readonly pending = signal(false);
  private readonly failure = signal(false);
  private readonly testSent = signal(false);

  private readonly protectChange = this.documentWork.protect(this.pending, this.destroy);

  private context?: PushSession;
  private consumers = 0;

  readonly permission = signal<NotificationPermission>('default');

  readonly support = computed(() => {
    const view = this.view();

    return view ? pushSupport(view) : 'unsupported';
  });
  readonly handheld = computed(() => {
    const view = this.view();

    return view ? isPhoneOrTablet(view) : false;
  });
  readonly visible = computed(() => this.session.full() && this.online() && Boolean(this.status()?.publicKey));
  readonly paymentReminders = computed(() =>
    this.online() ? this.session.full() && this.status()?.paymentReminders === true : this.cachedPaymentCapability(),
  );
  readonly statusKnown = computed(() => this.status() !== null);
  readonly on = computed(() => this.permission() === 'granted' && this.enabled());

  readonly connected = this.online.asReadonly();
  readonly ready = this.currentRegistration.asReadonly();
  readonly busy = this.pending.asReadonly();
  readonly error = this.failure.asReadonly();
  readonly confirmed = this.testSent.asReadonly();

  open(): () => void {
    this.consumers++;
    this.refreshCurrent();

    return () => {
      this.consumers--;
    };
  }

  async toggle(turnOn: boolean): Promise<void> {
    const context = this.context;
    const view = this.view();
    const key = this.status()?.publicKey;

    if (!view || !context?.registration || !key || this.pending() || !this.isCurrent(context)) {
      return;
    }

    const registration = context.registration;

    await this.run(context, async () => {
      if (!turnOn) {
        await this.request(context, this.http.delete(endpoint, requestOptions));

        this.enabled.set(false);
        this.status.set({ ...this.status(), publicKey: key, subscription: null });

        await context.local?.unsubscribe();

        context.local = null;

        return;
      }

      // This runs synchronously from the switch event, with the key and registration already loaded.
      if (view.Notification.permission !== 'granted') {
        const permission = await view.Notification.requestPermission();

        this.permission.set(permission);
        this.assertCurrent(context);

        if (permission !== 'granted') {
          return;
        }
      }

      const local = await this.enroll(context, registration, key);

      context.reconciled = true;
      this.status.set({
        ...this.status(),
        publicKey: key,
        subscription: { endpoint: local.endpoint, locale: this.locale },
      });

      this.enabled.set(true);

      await this.clearOtherLocale();
    });
  }

  async sendTest(): Promise<void> {
    const context = this.context;

    if (!context || !this.on() || this.pending() || !this.isCurrent(context)) {
      return;
    }

    await this.run(context, async () => {
      try {
        await this.request(context, this.http.post(`${endpoint}/test`, {}, requestOptions));

        this.testSent.set(true);
      } catch (error) {
        if (error instanceof HttpErrorResponse && (error.status === 404 || error.status === 410)) {
          this.enabled.set(false);
          const key = this.status()?.publicKey ?? null;

          this.status.set({ ...this.status(), publicKey: key, subscription: null });

          await context.local?.unsubscribe().catch(() => undefined);

          context.local = null;
        }

        throw error;
      }
    });
  }

  unsubscribeOnLogout(): void {
    const view = this.view();

    if (!view?.PushManager || view.Notification?.permission !== 'granted' || !view.navigator.serviceWorker) {
      return;
    }

    const local = this.context?.local;

    if (local) {
      void local.unsubscribe().catch(() => undefined);
    } else {
      void this.unsubscribeLocale(this.locale);
    }

    void this.clearOtherLocale();
  }

  private get locale(): PushLocale {
    return this.base === '/app/es/' ? 'es' : 'en';
  }

  private registration(locale: PushLocale) {
    const view = this.view()!;

    return localeRegistration(view.navigator.serviceWorker, new URL(`/app/${locale}/`, view.location.origin));
  }

  private clearOtherLocale(): Promise<void> {
    return this.unsubscribeLocale(this.locale === 'en' ? 'es' : 'en');
  }

  private async unsubscribeLocale(locale: PushLocale): Promise<void> {
    const view = this.view()!;

    await this.registration(locale)
      .then((registration) => getPushSubscription(view, registration))
      .then((subscription) => subscription?.unsubscribe())
      .catch(() => undefined);
  }

  private async enroll(context: PushSession, registration: ServiceWorkerRegistration, key: string) {
    this.assertCurrent(context);

    const prior = context.local;
    let local = prior;

    if (!local || !usesApplicationKey(local, key)) {
      await local?.unsubscribe();

      context.local = null;

      const subscribed = await subscribePush(registration, key);

      local = subscribed;
      context.local = subscribed;
    }

    try {
      await this.put(context, local);
    } catch (error) {
      if (local !== prior) {
        await local.unsubscribe().catch(() => undefined);

        context.local = null;
      }

      throw error;
    }

    return local;
  }

  private async put(context: PushSession, subscription: PushSubscription): Promise<void> {
    const device = await this.device.binding(context.ownerId);
    const { keys } = subscription.toJSON();

    this.assertCurrent(context);

    await this.request(
      context,
      this.http.put(
        endpoint,
        {
          endpoint: subscription.endpoint,
          keys,
          locale: this.locale,
          ...(device && {
            vaultDeviceId: device.vaultDeviceId,
            vaultProduct: nonLegacyVaultProduct(device.vaultProduct),
          }),
        },
        requestOptions,
      ),
    );
  }

  private request<T>(context: PushSession, response: Observable<T>): Promise<T> {
    this.assertCurrent(context);

    return firstValueFrom(response.pipe(takeUntil(fromEvent(context.cancel, 'abort'))));
  }

  private isCurrent(context: PushSession): boolean {
    return (
      this.context === context &&
      !context.cancel.aborted &&
      this.session.full() &&
      this.session.operationVersion() === context.version &&
      this.session.user()?.id === context.ownerId
    );
  }

  private assertCurrent(context: PushSession): void {
    if (!this.isCurrent(context)) {
      throw new Error('push_session_changed');
    }
  }

  private async run(context: PushSession, action: () => Promise<void>): Promise<void> {
    this.pending.set(true);
    this.failure.set(false);
    this.testSent.set(false);

    try {
      await action();
    } catch {
      if (this.isCurrent(context)) {
        this.failure.set(true);
      }
    } finally {
      if (this.context === context) {
        this.pending.set(false);
      }
    }
  }

  private refreshCurrent(): void {
    const context = this.context;
    const view = this.view();

    const needsReconcile = this.permission() === 'granted' && !context?.reconciled;

    if (!context || !view || !this.isCurrent(context) || context.refreshing || this.pending() || !this.online()) {
      return;
    }

    if (!this.consumers && !needsReconcile) {
      return;
    }

    context.refreshing = this.refresh(context, view).finally(() => {
      context.refreshing = undefined;
    });
  }

  private async refresh(context: PushSession, view: PushWindow): Promise<void> {
    const support = this.support();

    if (!this.consumers && support !== 'available') {
      return;
    }

    try {
      const status = await this.request(context, this.http.get<PushStatus>(endpoint, requestOptions));

      this.assertCurrent(context);
      this.status.set(status);
      this.enabled.set(Boolean(status.subscription) && context.reconciled);
      const paymentCapability = status.paymentReminders === true;

      this.cachedPaymentCapability.set(paymentCapability);

      try {
        view.sessionStorage.setItem(paymentCapabilityKey, paymentCapability ? 'on' : 'off');
      } catch {
        // Offline guidance can still use the last capability seen by this document.
      }

      const disabled = !status.publicKey && Boolean(status.subscription);

      if (support !== 'available' || this.permission() === 'denied' || disabled) {
        return;
      }

      const registration = await this.registration(this.locale);

      if (!registration) {
        // Angular starts registration during browser bootstrap. Prepare again when it controls the page.
        return;
      }

      const local = await getPushSubscription(view, registration);

      this.assertCurrent(context);
      context.registration = registration;
      context.local = local;

      if (view.Notification.permission === 'granted' && !context.reconciled) {
        await this.reconcile(context, registration, status).catch(() => {
          if (this.isCurrent(context)) {
            this.failure.set(true);
          }
        });
      }

      this.assertCurrent(context);
      this.currentRegistration.set(true);
    } catch {
      if (this.isCurrent(context)) {
        this.status.set(null);
        this.enabled.set(false);
      }
    }
  }

  private async reconcile(
    context: PushSession,
    registration: ServiceWorkerRegistration,
    { publicKey, subscription }: PushStatus,
  ): Promise<void> {
    if (!subscription) {
      await context.local?.unsubscribe();

      context.local = null;
    } else if (publicKey) {
      const local = context.local;
      const matchingEndpoint = local?.endpoint === subscription.endpoint && subscription.locale === this.locale;

      if (!matchingEndpoint || !local || !usesApplicationKey(local, publicKey)) {
        const renewed = await this.enroll(context, registration, publicKey);

        this.status.set({
          ...this.status(),
          publicKey,
          subscription: { endpoint: renewed.endpoint, locale: this.locale },
        });
      }

      this.assertCurrent(context);
      this.enabled.set(true);
    }

    this.assertCurrent(context);
    context.reconciled = true;

    await this.clearOtherLocale();
  }

  private readonly browserEvents = afterNextRender(() => {
    const view = this.document.defaultView;

    if (!view) {
      return;
    }

    try {
      this.cachedPaymentCapability.set(view.sessionStorage.getItem(paymentCapabilityKey) === 'on');
    } catch {
      // No known configuration is available after an offline reload.
    }

    const update = () => {
      this.online.set(view.navigator.onLine);
      const permission = view.Notification?.permission ?? 'default';

      if (permission !== this.permission() && this.context) {
        this.context.reconciled = false;
      }

      this.permission.set(permission);
      this.refreshCurrent();
    };
    const visibility = () => {
      if (this.document.visibilityState === 'visible') {
        update();
      }
    };
    const stop = new AbortController();
    const options = { signal: stop.signal };

    this.document.addEventListener('visibilitychange', visibility, options);
    view.addEventListener('online', update, options);
    view.addEventListener('offline', update, options);
    view.navigator.serviceWorker?.addEventListener('controllerchange', update, options);
    this.destroy.onDestroy(() => stop.abort());
    update();
    this.view.set(view);
  });

  private readonly fullSession = effect(() => {
    const view = this.view();
    const version = this.session.operationVersion();
    const ownerId = this.session.full() && this.session.snapshot().method !== 'local-agent' && this.session.user()?.id;

    untracked(() => {
      if (view && ownerId && this.context?.ownerId === ownerId && this.context.version === version) {
        this.refreshCurrent();

        return;
      }

      this.context =
        view && ownerId ? { ownerId, version, cancel: this.session.cancellation(), reconciled: false } : undefined;

      this.status.set(null);
      this.currentRegistration.set(false);
      this.enabled.set(false);
      this.pending.set(false);
      this.failure.set(false);
      this.testSent.set(false);
      this.refreshCurrent();
    });
  });
}
