import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  afterRenderEffect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { Button, Dialog, Heading, Text } from '@nive/web-angular/ui';

type Confirmation = {
  title: string;
  description?: string;
  status?: string;
  lines: readonly string[];
  action: string;
  cancelAction?: string;
  destructive?: boolean;
  readOnly?: boolean;
  touchTargets?: boolean;
};

@Component({
  selector: 'app-ledger-confirmation',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Dialog, Heading, Text],
  template: `
    <dialog
      appUI
      #dialog="appUIDialog"
      [attr.aria-label]="pending()?.title"
      (close)="finish()"
      (cancel)="cancelPending($event)"
    >
      @if (pending(); as request) {
        <div class="grid gap-4 wrap-anywhere">
          <h2 appUI uiSize="md">{{ request.title }}</h2>

          @if (request.status) {
            <p #status appUI role="status" tabindex="-1">{{ request.status }}</p>
          }

          @if (request.description) {
            <p appUI>{{ request.description }}</p>
          }

          <ul class="grid gap-2">
            @for (line of request.lines; track $index) {
              <li>{{ line }}</li>
            }
          </ul>

          <div class="flex flex-wrap gap-2 max-sm:ui-stacked-actions">
            @if (!request.readOnly) {
              <button
                #confirm
                appUI
                #confirmButton="appButton"
                uiBusyDelay="300"
                type="button"
                [variant]="request.destructive ? 'danger' : 'primary'"
                [class.min-h-11]="request.touchTargets"
                (click)="confirmButton.track(accept(dialog))"
                (keydown.shift.tab)="wrapFocus($event, cancel)"
              >
                {{ request.action }}
              </button>

              <button
                #cancel
                appUI
                type="button"
                variant="secondary"
                autofocus
                [disabled]="confirmButton.pending()"
                [class.min-h-11]="request.touchTargets"
                (click)="dialog.close()"
                (keydown.tab)="wrapFocus($event, confirm)"
              >
                @if (request.cancelAction) {
                  {{ request.cancelAction }}
                } @else {
                  <ng-container i18n="@@personalCancel">Cancel</ng-container>
                }
              </button>
            } @else {
              <button
                appUI
                type="button"
                autofocus
                class="min-h-11"
                (click)="dialog.close()"
                i18n="@@keptChangeCloseReview"
              >
                Close review
              </button>
            }
          </div>
        </div>
      }
    </dialog>
  `,
})
export class LedgerConfirmation {
  private readonly destroyRef = inject(DestroyRef);

  private readonly dialog = viewChild.required(Dialog);

  private readonly status = viewChild<ElementRef<HTMLElement>>('status');

  private cancel?: () => void;
  private readonly cancelOnDestroy = this.destroyRef.onDestroy(() => this.cancel?.());

  private commit?: () => Promise<void>;

  protected readonly committing = signal(false);

  readonly pending = signal<Confirmation | null>(null);

  request<T>(confirmation: Confirmation, commit: () => Promise<T>): Promise<T | null> {
    if (this.pending()) {
      return Promise.resolve(null);
    }

    return new Promise((resolve, reject) => {
      this.cancel = () => resolve(null);
      this.commit = async () => {
        const submitting = this.pending();

        try {
          const result = await commit();

          if (submitting === this.pending()) {
            resolve(result);
          }
        } catch (error) {
          reject(error);
        }
      };

      this.pending.set(confirmation);
    });
  }

  refresh(confirmation: Confirmation) {
    this.pending.set(confirmation);
  }

  protected async accept(dialog: Dialog): Promise<void> {
    if (this.committing() || !this.commit) {
      return;
    }

    const submitting = this.pending();
    const cancel = this.cancel;

    this.cancel = undefined;

    this.committing.set(true);

    try {
      await this.commit();
    } finally {
      if (!this.destroyRef.destroyed) {
        this.committing.set(false);

        if (submitting === this.pending()) {
          dialog.close();
        } else {
          this.cancel = cancel;
        }
      }
    }
  }

  protected cancelPending(event: Event): void {
    if (this.committing()) {
      event.preventDefault();
    }
  }

  protected wrapFocus(event: Event, button: HTMLButtonElement): void {
    if (button.disabled) {
      return;
    }

    event.preventDefault();
    button.focus();
  }

  protected finish(): void {
    this.pending.set(null);
    this.cancel?.();
    this.cancel = undefined;
    this.commit = undefined;
  }

  private readonly show = afterRenderEffect({
    write: () => {
      if (!this.pending()) {
        return;
      }

      this.dialog().showModal();
      this.status()?.nativeElement.focus();
    },
  });
}
