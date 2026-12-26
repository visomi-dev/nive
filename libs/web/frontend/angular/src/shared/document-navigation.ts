import { DOCUMENT } from '@angular/common';
import { Service, afterNextRender, inject, DestroyRef, signal } from '@angular/core';

@Service()
export class DocumentNavigation {
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly destroyRef = inject(DestroyRef);

  private readonly leaving = signal(false);

  readonly pending = this.leaving.asReadonly();

  start(href: string, { replace = false } = {}): boolean {
    if (!this.view) {
      return false;
    }

    if (replace) {
      this.view.location.replace(href);
    } else {
      this.view.location.assign(href);
    }

    this.leaving.set(true);

    return true;
  }

  private readonly restore = afterNextRender(() => {
    const reset = (event: PageTransitionEvent) => {
      if (event.persisted) {
        this.leaving.set(false);
      }
    };

    this.view?.addEventListener('pageshow', reset);
    this.destroyRef.onDestroy(() => this.view?.removeEventListener('pageshow', reset));
  });
}
