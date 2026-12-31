import { Service, computed, signal, type DestroyRef } from '@angular/core';

type WorkSource = { active: () => boolean; kind: 'vault' | 'work' };

/** Activity that must survive application-initiated document replacement. */
@Service()
export class DocumentWork {
  private readonly sources = signal<readonly WorkSource[]>([]);

  private readonly pending = signal<ReadonlySet<string>>(new Set());

  readonly vaultOpen = computed(() => this.sources().some(({ active, kind }) => kind === 'vault' && active()));
  readonly inProgress = computed(
    () => this.pending().size > 0 || this.sources().some(({ active, kind }) => kind === 'work' && active()),
  );

  // An encrypted outbox can still need sync after its route or vault closes.
  setPending(scope: string, pending: boolean): void {
    this.pending.update((current) => {
      if (current.has(scope) === pending) {
        return current;
      }

      const next = new Set(current);

      if (pending) {
        next.add(scope);
      } else {
        next.delete(scope);
      }

      return next;
    });
  }

  protect(active: () => boolean, lifetime: DestroyRef, kind: WorkSource['kind'] = 'work'): void {
    const source = { active, kind };

    this.sources.update((sources) => [...sources, source]);
    lifetime.onDestroy(() => this.sources.update((sources) => sources.filter((entry) => entry !== source)));
  }
}
