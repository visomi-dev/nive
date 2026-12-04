import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  afterRenderEffect,
  inject,
  signal,
  viewChild,
} from '@angular/core';

import { Button, Dialog, Heading, Text } from '../../ui';

type Confirmation = {
  title: string;
  description?: string;
  lines: readonly string[];
  action: string;
  destructive?: boolean;
};

@Component({
  selector: 'app-ledger-confirmation',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Dialog, Heading, Text],
  template: `
    <dialog appUI #dialog="appUIDialog" [attr.aria-label]="pending()?.title" (close)="finish()">
      @if (pending(); as request) {
        <div class="grid gap-4 wrap-anywhere">
          <h2 appUI uiSize="md">{{ request.title }}</h2>

          @if (request.description) {
            <p appUI>{{ request.description }}</p>
          }

          <ul class="grid gap-2">
            @for (line of request.lines; track $index) {
              <li>{{ line }}</li>
            }
          </ul>

          <div class="flex flex-wrap gap-2">
            <button
              #cancel
              appUI
              type="button"
              variant="secondary"
              autofocus
              (click)="dialog.close()"
              (keydown.shift.tab)="wrapFocus($event, confirm)"
              i18n="@@personalCancel"
            >
              Cancel
            </button>

            <button
              #confirm
              appUI
              type="button"
              [variant]="request.destructive ? 'danger' : 'primary'"
              (click)="accept(dialog)"
              (keydown.tab)="wrapFocus($event, cancel)"
            >
              {{ request.action }}
            </button>
          </div>
        </div>
      }
    </dialog>
  `,
})
export class LedgerConfirmation {
  private resolve?: (approved: boolean) => void;
  private readonly cancelOnDestroy = inject(DestroyRef).onDestroy(() => this.resolve?.(false));

  private readonly dialog = viewChild.required(Dialog);

  private approved = false;

  protected readonly pending = signal<Confirmation | null>(null);

  request(confirmation: Confirmation): Promise<boolean> {
    if (this.pending()) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      this.resolve = resolve;
      this.pending.set(confirmation);
    });
  }

  protected accept(dialog: Dialog): void {
    this.approved = true;
    dialog.close();
  }

  protected wrapFocus(event: Event, button: HTMLButtonElement): void {
    event.preventDefault();
    button.focus();
  }

  protected finish(): void {
    this.pending.set(null);
    this.resolve?.(this.approved);
    this.resolve = undefined;
    this.approved = false;
  }

  private readonly show = afterRenderEffect({
    write: () => {
      if (this.pending()) {
        this.dialog().showModal();
      }
    },
  });
}
