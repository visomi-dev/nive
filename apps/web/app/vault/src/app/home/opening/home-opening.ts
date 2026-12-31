import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, computed, inject, signal, type ViewContainerRef } from '@angular/core';
import { NavigationStart, Router } from '@angular/router';
import { delayedLoading } from '@nive/web-angular/ui/feedback/delayed-loading';

import { clearCombinedPrf } from '../../shared/passkey/combined-prf';
import type { PasskeyEntryLinks } from '../../shared/passkey/passkey-entry/passkey-entry';
import { vaultLockChannel } from '../../shared/vault/vault-auto-lock';

type Entry = { links: PasskeyEntryLinks; google?: boolean; googleFailed?: boolean };
type Opening = { entry?: Entry; lifetime: AbortController };
export type HomeHeader = { container: ViewContainerRef; field: HTMLElement; mark: HTMLElement };

@Service()
export class HomeOpening {
  private readonly document = inject(DOCUMENT);
  private readonly router = inject(Router);
  private readonly destroy = inject(DestroyRef);

  private readonly active = signal<Opening | null>(null);

  private readonly teardown = this.destroy.onDestroy(() => this.cancel());

  private leave?: () => void;
  private departureAllowed = false;

  readonly header = signal<HomeHeader | null>(null);
  readonly arriving = signal(false);
  readonly carried = signal(false);

  readonly entry = computed(() => this.active()?.entry);
  readonly pending = computed(() => this.active() !== null);

  readonly slow = delayedLoading(this.pending, this.active);

  begin(entry?: Entry): void {
    if (this.active()) {
      return;
    }

    const lifetime = new AbortController();

    this.departureAllowed = Boolean(entry);
    this.active.set({ entry, lifetime });
    this.arriving.set(false);
    const subscription = this.router.events.subscribe((event) => this.handleNavigation(event));

    lifetime.signal.addEventListener('abort', () => subscription.unsubscribe(), { once: true });
    this.document.defaultView?.addEventListener('pagehide', () => this.cancel(), { signal: lifetime.signal });
  }

  watch(cancellation: AbortSignal): void {
    const current = this.active();

    if (!current) {
      return;
    }

    if (cancellation.aborted) {
      this.cancel();

      return;
    }

    cancellation.addEventListener('abort', () => this.cancel(), { signal: current.lifetime.signal });
  }

  onCancel(cleanup: () => void): void {
    if (this.active()) {
      this.leave = cleanup;
    }
  }

  watchLock(ownerId: string | undefined): void {
    const current = this.active();

    if (!current || !ownerId) {
      return;
    }

    const channel = vaultLockChannel(ownerId, () => this.cancel());

    current.lifetime.signal.addEventListener('abort', () => channel?.close(), { once: true });
  }

  complete(header: HomeHeader): void {
    this.arriving.set(this.slow());
    this.header.set(header);
    this.end();
  }

  finishAtUnlock(): void {
    // The signed-in session still owns the passkey result when Home needs a manual unlock.
    this.end();
  }

  cancel(): void {
    if (!this.active()) {
      return;
    }

    const leave = this.leave;

    this.end();
    this.arriving.set(false);
    clearCombinedPrf(this.document.defaultView);
    leave?.();
  }

  private end(): void {
    this.active()?.lifetime.abort();
    this.active.set(null);
    this.carried.set(false);
    this.leave = undefined;
  }

  private handleNavigation(event: unknown): void {
    if (!(event instanceof NavigationStart)) {
      return;
    }

    if (this.departureAllowed && event.navigationTrigger === 'imperative' && /^\/home(?:[?#]|$)/.test(event.url)) {
      this.departureAllowed = false;
      this.carried.set(true);

      return;
    }

    if (!this.entry()) {
      this.finishAtUnlock();

      return;
    }

    this.cancel();
  }
}
