import { DestroyRef, Service, afterNextRender, inject, signal } from '@angular/core';
import { localCalendarDate } from '@nive/finance';

@Service()
export class LedgerDay {
  private readonly destroyRef = inject(DestroyRef);

  private readonly date = signal(localCalendarDate(new Date()));

  readonly today = this.date.asReadonly();

  private readonly trackLocalDay = afterNextRender(() => {
    let timer: number | undefined;
    const updateDay = () => {
      const now = new Date();
      const midnight = new Date(now);

      this.date.set(localCalendarDate(now));
      midnight.setHours(24, 0, 0, 0);
      window.clearTimeout(timer);
      timer = window.setTimeout(updateDay, Math.min(60_000, midnight.getTime() - now.getTime()));
    };

    updateDay();
    window.addEventListener('focus', updateDay);
    document.addEventListener('visibilitychange', updateDay);
    this.destroyRef.onDestroy(() => {
      window.removeEventListener('focus', updateDay);
      document.removeEventListener('visibilitychange', updateDay);
      window.clearTimeout(timer);
    });
  });
}
