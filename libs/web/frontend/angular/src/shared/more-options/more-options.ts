import { ChangeDetectionStrategy, Component, ElementRef, input, signal, viewChild } from '@angular/core';

import { Button, Dialog } from '../../ui';

@Component({
  selector: 'app-more-options',
  imports: [Button, Dialog],
  host: {
    '[style.--options-edge]': 'position()?.edge',
    '[style.--options-right]': 'position()?.right',
    '[class.options-above]': 'position()?.above',
    '(click)': 'onClick($event)',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <button
      #trigger
      appUI
      variant="ghost"
      size="icon"
      type="button"
      [attr.aria-label]="label()"
      [attr.aria-expanded]="expanded()"
      aria-haspopup="dialog"
      (click)="open()"
    >
      <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">
        <circle cx="5" cy="12" r="1.75" />

        <circle cx="12" cy="12" r="1.75" />

        <circle cx="19" cy="12" r="1.75" />
      </svg>
    </button>

    <dialog
      #panel
      appUI
      uiSize="sm"
      [attr.aria-label]="label()"
      (cancel)="cancel($event)"
      (pointerdown)="rememberBackdropPress($event)"
    >
      <ng-content />

      <button appUI variant="ghost" type="button" class="sheet-close" (click)="close()" i18n="@@moreOptionsClose">
        Close options
      </button>
    </dialog>
  `,
  styleUrl: './more-options.css',
})
export class MoreOptions {
  private readonly trigger = viewChild.required<ElementRef<HTMLButtonElement>>('trigger');
  private readonly panel = viewChild.required<ElementRef<HTMLDialogElement>>('panel');

  private backdropPressed = false;

  protected readonly expanded = signal(false);
  protected readonly position = signal<{ edge: string; right: string; above: boolean } | null>(null);

  readonly label = input($localize`:@@moreOptions:More options`);

  close(): void {
    this.backdropPressed = false;
    this.panel().nativeElement.close();
    this.expanded.set(false);
  }

  protected open(): void {
    const trigger = this.trigger().nativeElement;
    const { top, bottom, right } = trigger.getBoundingClientRect();
    const { clientHeight, clientWidth } = trigger.ownerDocument.documentElement;
    const below = clientHeight - bottom;
    const above = below < 192 && top > below;

    this.position.set({
      edge: `${(above ? clientHeight - top : bottom) + 4}px`,
      right: `${clientWidth - right}px`,
      above,
    });

    // Safari does not focus a button on pointer activation.
    trigger.focus({ preventScroll: true });
    this.panel().nativeElement.showModal();
    this.expanded.set(true);
  }

  protected cancel(event: Event): void {
    event.preventDefault();
    this.close();
  }

  protected rememberBackdropPress(event: PointerEvent): void {
    this.backdropPressed = this.isBackdrop(event);
  }

  protected onClick(event: MouseEvent): void {
    const panel = this.panel().nativeElement;

    if (!panel.open) {
      return;
    }

    const backdropClick = this.backdropPressed && this.isBackdrop(event);

    this.backdropPressed = false;

    if (backdropClick) {
      this.close();

      return;
    }

    const target = event.target as Element;
    const action = target.closest('a[app-action-row], button[app-action-row]');

    // Clicks from projected native buttons and links include keyboard activation.
    if (!action || !panel.contains(action) || action.matches(':disabled, [aria-disabled="true"]')) {
      return;
    }

    this.close();
  }

  private isBackdrop(event: MouseEvent): boolean {
    const panel = this.panel().nativeElement;

    if (event.target !== panel) {
      return false;
    }

    // Backdrop clicks target the dialog itself, just like clicks on its padding.
    const { left, right, top, bottom } = panel.getBoundingClientRect();

    return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
  }
}
