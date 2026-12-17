import { Service, computed, signal } from '@angular/core';

@Service()
export class ButtonProgress {
  private readonly count = signal(0);

  readonly active = computed(() => this.count() > 0);

  start(): () => void {
    this.count.update((count) => count + 1);

    return () => this.count.update((count) => count - 1);
  }
}
