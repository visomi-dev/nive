import { DestroyRef, Service, afterNextRender, inject, signal } from '@angular/core';
import { localCalendarDate } from '@nive/finance';

@Service()
export class LedgerDay {
  private readonly destroyRef = inject(DestroyRef);

  private readonly date = signal(localCalendarDate(new Date()));

  readonly today = this.date.asReadonly();

  private readonly trackLocalDay = afterNextRender(() => {
    let timer: number;
    const updateDay = () => {
      const now = new Date();
      const midnight = new Date(now);

      this.date.set(localCalendarDate(now));
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(updateDay, midnight.getTime() - now.getTime());
    };

    updateDay();
    this.destroyRef.onDestroy(() => window.clearTimeout(timer));
  });
}
