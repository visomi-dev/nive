import { DOCUMENT } from '@angular/common';
import type { ElementRef } from '@angular/core';
import {
  Component,
  afterNextRender,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { webSurface } from '@nive/web-angular/shared/web-surface';
import { Button, Loader } from '@nive/web-angular/ui';
import type { Pending, SessionView } from '@nive/web-angular/auth/session/models';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { GoogleProgress } from '../google-progress/google-progress';
import { Google } from '../google';

import { skeleton } from '@visomi-stack/web-frontend-ui';

@Component({
  selector: 'app-google-button',
  imports: [Button, Loader, AuthFeedback, GoogleProgress],
  providers: [Action, AuthHttp, Google],
  host: { class: 'flex w-full max-w-[400px] min-w-0 flex-col gap-3 self-center' },
  templateUrl: './google-button.html',
})
export class GoogleButton {
  private readonly google = inject(Google);
  private readonly document = inject(DOCUMENT);

  private readonly initializing = signal(true);

  private readonly button = viewChild.required<ElementRef<HTMLElement>>('button');

  protected readonly splitOrigin = signal(false);
  protected readonly submitted = signal(false);

  readonly action = inject(Action);

  readonly intent = input<'login' | 'link' | 'reauth'>('login');
  readonly checking = input(false);
  protected readonly loading = computed(
    () =>
      this.intent() === 'login' &&
      !this.action.error() &&
      (this.checking() ||
        this.initializing() ||
        this.action.pending() === 'load' ||
        this.action.pending() === 'retry' ||
        this.google.rendering()),
  );

  protected readonly skeleton = skeleton.classes();

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly requireEmail = input(false, { alias: 'require-email' });
  readonly disabled = input(false);
  readonly completed = output<SessionView | (Pending & { factor: 'email' })>();
  readonly processing = output<boolean>();

  readonly pending = signal(false);

  render(retry = false): void {
    this.initializing.set(false);
    this.submitted.set(false);

    void this.action.run(
      () =>
        this.google.button(this.button().nativeElement, this.intent(), {
          requireEmail: this.requireEmail(),
          complete: (result) => {
            this.submitted.set(true);
            this.completed.emit(result);

            if (this.intent() === 'link' && 'access' in result) {
              this.render();
            }
          },
          failed: (error) => {
            void this.action.run(
              async () => {
                throw error;
              },
              { name: 'provider' },
            );
          },
          allowed: () => !this.disabled(),
          processing: (active) => {
            this.pending.set(active);
            this.processing.emit(active);
          },
        }),
      { name: retry ? 'retry' : 'load' },
    );
  }

  private readonly isolate = afterNextRender(() => this.splitOrigin.set(webSurface(this.document) === 'vault'));

  private readonly initialize = afterRenderEffect(() => {
    if (!this.checking() && webSurface(this.document) !== 'vault') {
      untracked(() => this.render());
    }
  });
}
