import { DestroyRef, Service, computed, effect, inject, signal, untracked } from '@angular/core';
import { Session } from '@nive/web-angular/auth/session/session';

import type { ActivityCheckpoint } from '../../../db/personal-activity';
import type { VaultResource } from '../../../db/vault-resource';
import { VaultWorkspace } from '../../../db/vault-workspace';

type Scope = NonNullable<ReturnType<VaultResource['personalActivityAccess']>>;
type Attempt = { scope: Scope; cursor: number; retry: number };
type Load = { attempt: Attempt; controller: AbortController };

/** Owns the verified history for the current Personal unlock. */
@Service({ autoProvided: false })
export class PersonalActivityState {
  private readonly workspace = inject(VaultWorkspace);
  private readonly session = inject(Session);
  private readonly destroy = inject(DestroyRef).onDestroy(() => this.clear());

  private readonly readers = signal(0);
  private readonly discoveries = signal(0);
  private readonly retryVersion = signal(0);
  private readonly pending = signal<Load | null>(null);
  private readonly result = signal<{ scope: Scope; checkpoint: ActivityCheckpoint } | null>(null);
  private readonly failure = signal<Scope | null>(null);

  private readonly resource = this.workspace.privateResource;

  private readonly scope = computed(
    () => {
      const target = this.workspace.target();

      return target && this.session.full() ? this.resource.personalActivityAccess(target) : null;
    },
    { equal: sameScope },
  );
  private readonly runtimes = computed(() =>
    this.resource.membership()?.registry.devices.filter((device) => device.localAgent),
  );
  private readonly linked = computed(
    () => this.runtimes()?.some(({ revokedAt, removalRequested }) => !revokedAt && !removalRequested) ?? false,
  );

  private attempt: Attempt | null = null;

  readonly history = computed(() => {
    const result = this.result();

    return result?.scope === this.scope() ? result.checkpoint.activity : null;
  });
  readonly canRead = computed(() => Boolean(this.scope() && this.runtimes()?.length));
  readonly visible = computed(() => {
    if (!this.scope()) {
      return false;
    }

    if (this.history()?.saves.length) {
      return true;
    }

    return this.linked();
  });
  readonly loading = computed(() => {
    const load = this.pending();

    return load !== null && load.attempt.scope === this.scope();
  });
  readonly failed = computed(() => {
    const scope = this.scope();

    return scope !== null && this.failure() === scope;
  });

  watch(): () => void {
    return this.observe(this.readers);
  }

  discover(): () => void {
    return this.observe(this.discoveries);
  }

  retry(): void {
    this.retryVersion.update((version) => version + 1);
  }

  private observe(counter: typeof this.readers): () => void {
    counter.update((count) => count + 1);

    return () => {
      counter.update((count) => count - 1);

      if (this.readers() || this.discovering()) {
        return;
      }

      this.attempt = null;
      this.cancel();
    };
  }

  private discovering(): boolean {
    return this.discoveries() > 0 && !this.linked();
  }

  private clear(scope?: Scope): void {
    if (!scope || this.attempt?.scope === scope) {
      this.attempt = null;
    }

    if (!scope || this.pending()?.attempt.scope === scope) {
      this.cancel();
    }

    if (!scope || this.result()?.scope === scope) {
      this.result.set(null);
    }

    if (!scope || this.failure() === scope) {
      this.failure.set(null);
    }
  }

  private cancel(): void {
    const load = this.pending();

    if (!load) {
      return;
    }

    this.attempt = null;
    load.controller.abort();
    this.pending.set(null);
  }

  private start(attempt: Attempt): void {
    const { scope } = attempt;
    const current = this.result();
    const load = { attempt, controller: new AbortController() };
    const lifetime = AbortSignal.any([load.controller.signal, scope.signal, scope.unlocked, scope.session]);

    this.attempt = attempt;
    this.pending.set(load);
    this.failure.set(null);

    void scope
      .load(lifetime, current?.scope === scope ? current.checkpoint : undefined)
      .then((checkpoint) => {
        if (this.pending() === load && !lifetime.aborted && this.scope() === scope) {
          this.result.set({ scope, checkpoint });
        }
      })
      .catch(() => {
        if (this.pending() === load && !lifetime.aborted && this.scope() === scope) {
          this.failure.set(scope);
        }
      })
      .finally(() => {
        if (this.pending() === load) {
          this.pending.set(null);
        }
      });
  }

  private readonly clearOnScopeChange = effect((onCleanup) => {
    const scope = this.scope();

    if (!scope) {
      return;
    }

    const lifetime = AbortSignal.any([scope.signal, scope.unlocked, scope.session]);
    const clear = () => this.clear(scope);

    lifetime.addEventListener('abort', clear, { once: true });
    onCleanup(() => {
      lifetime.removeEventListener('abort', clear);
      clear();
    });
  });

  private readonly refreshOpenHistory = effect(() => {
    const scope = this.scope();
    const cursor = this.resource.verifiedCursor();
    const open = this.readers() > 0 || this.discovering();
    const canRead = this.canRead();
    const retry = this.retryVersion();
    const pending = this.pending();

    if (!open || !scope || !canRead || cursor === null) {
      if (pending) {
        untracked(() => this.cancel());
      }

      return;
    }

    if (pending) {
      return;
    }

    const attempt = this.attempt;

    if (attempt?.scope === scope && attempt.cursor === cursor && attempt.retry === retry) {
      return;
    }

    untracked(() => this.start({ scope, cursor, retry }));
  });
}

function sameScope(previous: Scope | null, current: Scope | null): boolean {
  return (
    previous === current ||
    Boolean(
      current &&
      previous?.signal === current.signal &&
      previous.unlocked === current.unlocked &&
      previous.session === current.session &&
      previous.epoch === current.epoch &&
      previous.generation === current.generation,
    )
  );
}
