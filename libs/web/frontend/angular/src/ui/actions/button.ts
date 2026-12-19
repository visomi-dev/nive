import {
  DestroyRef,
  Directive,
  ElementRef,
  Renderer2,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  numberAttribute,
  signal,
} from '@angular/core';

import { ButtonProgress } from './button-progress';

import { button, type ButtonSize, type ButtonVariant } from '@visomi-stack/web-frontend-ui';

@Directive({
  selector: 'button[appUI]:not([appUI=nav-item])',
  exportAs: 'appButton',
  host: {
    type: 'button',
    '[class]': 'classes()',
    '[attr.aria-busy]': 'busy()',
    '[attr.aria-disabled]': 'pending() ? true : null',
  },
})
export class Button {
  private readonly renderer = inject(Renderer2);
  private readonly progress = inject(ButtonProgress);
  private readonly destroyRef = inject(DestroyRef);

  private readonly tracked = signal(false);
  private readonly elapsed = signal(false);

  private readonly element = inject<ElementRef<HTMLButtonElement>>(ElementRef);

  readonly variant = input<ButtonVariant>('primary');
  readonly size = input<ButtonSize>('md');
  protected readonly classes = computed(() => button.classes({ variant: this.variant(), size: this.size() }));

  readonly uiBusy = input<boolean | null>(null);
  readonly uiBusyPaused = input(false);
  readonly uiBusyDelay = input(0, { transform: numberAttribute });

  readonly pending = computed(() => this.tracked() || this.uiBusy() === true);
  protected readonly busy = computed(() => {
    if (this.uiBusy() === null && !this.uiBusyDelay() && !this.pending()) {
      return null;
    }

    return this.pending() && !this.uiBusyPaused() && (!this.uiBusyDelay() || this.elapsed());
  });

  async track(work: Promise<unknown> | void): Promise<void> {
    if (!work || this.tracked()) {
      return;
    }

    this.tracked.set(true);
    this.elapsed.set(false);

    try {
      await work;
    } finally {
      if (!this.destroyRef.destroyed) {
        this.tracked.set(false);
      }
    }
  }

  private readonly delay = effect((onCleanup) => {
    const delay = this.uiBusyDelay();

    this.elapsed.set(false);

    if (!delay || !this.pending() || this.uiBusyPaused()) {
      return;
    }

    const timer = setTimeout(() => this.elapsed.set(true), delay);

    onCleanup(() => clearTimeout(timer));
  });

  private readonly announce = effect((onCleanup) => {
    if (this.busy()) {
      onCleanup(this.progress.start());
    }
  });

  private readonly guard = afterRenderEffect({
    write: (onCleanup) => {
      if (this.pending()) {
        // Keep the native button focused while blocking pointer and keyboard activation.
        onCleanup(
          this.renderer.listen(
            this.element.nativeElement,
            'click',
            (event: Event) => {
              if (!this.pending()) {
                return;
              }

              event.preventDefault();
              event.stopImmediatePropagation();
            },
            { capture: true },
          ),
        );
      }
    },
  });
}
