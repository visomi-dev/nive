import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { computed, effect, inject, PLATFORM_ID, signal, type Signal } from '@angular/core';

/** Reveal progress only for the current wait. SSR always renders the reserved space. */
export function delayedLoading(active: Signal<boolean>, waitKey?: Signal<unknown>, documentStart?: Signal<boolean>) {
  const document = inject(DOCUMENT);
  const browser = isPlatformBrowser(inject(PLATFORM_ID));
  const wait = computed(() => {
    const key = waitKey?.();

    return active() ? { key, fromDocumentStart: documentStart?.() } : null;
  });
  const announced = signal<ReturnType<typeof wait>>(null);

  effect((onCleanup) => {
    const current = wait();
    const view = document.defaultView;

    if (!current || !browser || !view) {
      return;
    }

    const started = current.fromDocumentStart ? 0 : view.performance.now();
    let timeout: number | undefined;
    const schedule = () => {
      // The document fallback uses the same CSS duration before Angular starts.
      const duration = Number.parseFloat(
        view.getComputedStyle(document.documentElement).getPropertyValue('--ui-loading-delay-ms'),
      );

      if (Number.isFinite(duration)) {
        const remaining = duration - (view.performance.now() - started);

        if (remaining > 0) {
          timeout = view.setTimeout(() => announced.set(current), Math.ceil(remaining));
        } else {
          announced.set(current);
        }
      } else if (document.readyState !== 'complete') {
        view.addEventListener('load', schedule, { once: true });
      }
    };

    schedule();
    onCleanup(() => {
      view.removeEventListener('load', schedule);
      view.clearTimeout(timeout);
    });
  });

  return computed(() => wait() !== null && announced() === wait());
}
