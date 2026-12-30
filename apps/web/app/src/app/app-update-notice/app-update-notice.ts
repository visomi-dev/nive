import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { type ActivatedRoute, NavigationEnd, Router } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter } from 'rxjs';
import { DocumentNavigation } from '@nive/web-angular/shared/document-navigation';
import { DocumentWork } from '@nive/web-angular/shared/document-work';
import { Navigation } from '@nive/web-angular/shared/navigation';
import { Button, Dialog, Heading, Text } from '@nive/web-angular/ui';
import { ButtonProgress } from '@nive/web-angular/ui/actions/button-progress';

import { AppUpdates } from './app-updates';

export function hasFormContent(surface: HTMLElement): boolean {
  const editor = [
    ...surface.querySelectorAll('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'),
  ];
  const controls = surface.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    'input:not([type=hidden],[type=button],[type=submit],[type=reset],[type=image]), textarea, select',
  );

  return (
    editor.some((element) => Boolean(element.textContent?.trim())) ||
    [...controls].some((control) => {
      if (control.tagName === 'SELECT') {
        const options = [...(control as HTMLSelectElement).options];
        const defaults = options.filter((option) => option.defaultSelected);
        const selected = options.filter((option) => option.selected);

        return defaults.length
          ? defaults.some((option) => !option.selected) || defaults.length !== selected.length
          : selected.some((option) => (control as HTMLSelectElement).multiple || option !== options[0]);
      }

      const field = control as HTMLInputElement;

      if (field.type === 'checkbox' || field.type === 'radio') {
        return field.checked !== field.defaultChecked;
      }

      return !field.readOnly && (field.value.length > 0 || field.validity.badInput);
    })
  );
}

function protectsDocument(route: ActivatedRoute): boolean {
  return route.snapshot.data['protectDocument'] === true || route.children.some(protectsDocument);
}

@Component({
  selector: 'app-update-notice',
  imports: [Button, Dialog, Heading, Text],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './app-update-notice.html',
})
export class AppUpdateNotice {
  private readonly navigation = inject(Navigation);
  private readonly router = inject(Router);
  private readonly documentNavigation = inject(DocumentNavigation);
  private readonly work = inject(DocumentWork);
  private readonly buttons = inject(ButtonProgress);
  private readonly destroy = inject(DestroyRef);

  private readonly dialog = viewChild.required(Dialog);

  private readonly editing = signal(0);
  private readonly confirming = signal(false);
  private readonly routeChanged = toSignal(this.router.events.pipe(filter((event) => event instanceof NavigationEnd)));

  private readonly protectedRoute = computed(() => {
    this.routeChanged();

    return protectsDocument(this.router.routerState.root);
  });

  private readonly dialogElement = viewChild.required<ElementRef<HTMLDialogElement>>('confirm');

  protected readonly updates = inject(AppUpdates);

  protected readonly canApply = computed(
    () => this.updates.canApply() && !this.navigation.active() && !this.documentNavigation.pending(),
  );

  readonly surface = input.required<HTMLElement>();

  protected apply(): void {
    if (!this.canApply()) {
      return;
    }

    if (this.hasWork()) {
      this.dialog().showModal();
      this.confirming.set(true);

      return;
    }

    this.updates.reload(false);
  }

  protected closeConfirmation(): void {
    this.dialog().close();
  }

  protected confirmationClosed(): void {
    this.confirming.set(false);
  }

  protected confirmUpdate(): void {
    if (!this.canApply()) {
      return;
    }

    this.updates.reload(false);
    this.closeConfirmation();
  }

  private hasWork(): boolean {
    return (
      this.work.inProgress() ||
      this.buttons.active() ||
      this.protectedRoute() ||
      [...this.surface().getElementsByTagName('dialog')].some(
        (dialog) => dialog.open && dialog !== this.dialogElement().nativeElement,
      ) ||
      hasFormContent(this.surface())
    );
  }

  private readonly watchForms = afterNextRender(() => {
    const events = new AbortController();
    const changed = () => this.editing.update((revision) => revision + 1);

    for (const event of ['input', 'change', 'reset', 'close']) {
      this.surface().addEventListener(event, changed, { capture: true, signal: events.signal });
    }

    this.destroy.onDestroy(() => events.abort());
  });

  private readonly applyWhenSafe = afterRenderEffect({
    read: () => {
      if (
        !this.canApply() ||
        this.confirming() ||
        (!this.navigation.initialRouteReady() && !this.navigation.initialRouteFailed()) ||
        this.work.vaultOpen()
      ) {
        return;
      }

      this.editing();

      if (!this.hasWork()) {
        this.updates.reload(true);
      }
    },
  });
}
