import { DOCUMENT, DestroyRef, Service, afterNextRender, computed, inject, signal } from '@angular/core';

type Phase = 'idle' | 'syncing' | 'synced' | 'retry';

@Service()
export class VaultSyncStatus {
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);

  private readonly state = signal<Phase>('idle');
  private readonly online = signal(true);
  private readonly pending = signal(false);
  private readonly writing = signal(false);
  private readonly limitWaits = signal(0);
  private readonly actionLimitWaits = signal(0);
  private readonly lastSuccess = signal<number | null>(null);

  private retryAction?: () => void;

  readonly waitingForLimit = computed(() => this.limitWaits() + this.actionLimitWaits() > 0);

  readonly phase = this.state.asReadonly();
  readonly displayPhase = computed(() => {
    const online = this.online();
    // The encrypted outbox can become pending before the active write starts its upload.
    const phase = online && this.writing() ? 'syncing' : this.phase();

    if (phase === 'syncing' && online && this.waitingForLimit()) {
      return 'resuming';
    }

    if (online && this.actionLimitWaits() > 0) {
      return 'continuing';
    }

    const showPending = !online || phase === 'idle' || phase === 'synced';

    if (this.pending() && showPending) {
      return 'waiting';
    }

    return online || phase === 'idle' ? phase : 'offline';
  });

  readonly hasPendingChanges = this.pending.asReadonly();
  readonly networkOnline = this.online.asReadonly();
  readonly lastSyncedAt = this.lastSuccess.asReadonly();

  show(phase: Phase, retry?: () => void): void {
    this.retryAction = retry;
    this.state.set(phase);

    if (phase === 'synced') {
      this.lastSuccess.set(Date.now());
    }
  }

  async track(
    work: () => Promise<void>,
    {
      current,
      ready,
      synchronized,
      conflict,
      retry,
      onSynchronized,
    }: {
      current: () => void;
      ready: () => boolean;
      synchronized: () => boolean;
      conflict: () => boolean;
      retry: () => void;
      onSynchronized?: () => void;
    },
  ): Promise<void> {
    this.show('syncing');

    try {
      await work();

      current();

      if (ready()) {
        const synced = synchronized();

        this.show(synced ? 'synced' : 'idle');

        if (synced) {
          onSynchronized?.();
        }
      }
    } catch (error) {
      current();

      if (!ready()) {
        throw error;
      }

      if (conflict()) {
        this.show('idle');
      } else {
        this.show('retry', retry);
      }

      throw error;
    }
  }

  async duringLimitWait(wait: () => Promise<void>, action = false): Promise<void> {
    const waiting = action ? this.actionLimitWaits : this.limitWaits;

    waiting.update((count) => count + 1);

    try {
      await wait();
    } finally {
      waiting.update((count) => count - 1);
    }
  }

  setPending(pending: boolean): void {
    this.pending.set(pending);
  }

  setWriting(writing: boolean): void {
    this.writing.set(writing);
  }

  reset(): void {
    this.show('idle');
    this.pending.set(false);
    this.writing.set(false);
    this.lastSuccess.set(null);
  }

  retry(): void {
    this.retryAction?.();
  }

  refreshNetworkState(): void {
    this.online.set(this.document.defaultView?.navigator.onLine ?? true);
  }

  private readonly watchNetwork = afterNextRender(() => {
    const view = this.document.defaultView;

    if (!view) {
      return;
    }

    const update = () => this.refreshNetworkState();

    update();
    view.addEventListener('online', update);
    view.addEventListener('offline', update);
    this.destroyRef.onDestroy(() => {
      view.removeEventListener('online', update);
      view.removeEventListener('offline', update);
    });
  });
}
