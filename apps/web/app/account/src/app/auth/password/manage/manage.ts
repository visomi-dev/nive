import { HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, afterNextRender, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { form, FormField, required, disabled, submit } from '@angular/forms/signals';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { LoadingSkeleton, Button, LinkButton, Heading, Text, Link, Field, Input, Card } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { Session } from '@nive/web-angular/auth/session/session';
import { Methods } from '@nive/web-angular/auth/session/methods';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { requiredMessage, focusInvalid } from '@nive/web-angular/auth/shared/form-errors';
import { Passwords } from '@nive/web-angular/auth/password/passwords';
import { passwordPolicy } from '@nive/web-angular/auth/password/validation';

@Component({
  selector: 'app-manage-password',
  imports: [
    LoadingSkeleton,
    NavigationHeading,
    Button,
    LinkButton,
    Heading,
    Text,
    Link,
    Field,
    Input,
    FormField,
    RouterLink,
    AuthFeedback,
    Card,
  ],
  providers: [Action, AuthHttp, Passwords, Methods, Journey],
  templateUrl: './manage.html',
})
export class ManagePassword {
  private readonly api = inject(Passwords);
  private readonly methods = inject(Methods);
  private readonly session = inject(Session);
  private readonly navigation = inject(AuthNavigation);
  private readonly destroyRef = inject(DestroyRef);

  private readonly owner = this.session.user()?.id;

  readonly model = signal({ password: '' });
  private readonly cleanup = this.destroyRef.onDestroy(() => this.model.set({ password: '' }));

  protected readonly links = inject(SurfaceLinks);

  readonly action = inject(Action);

  readonly exists = signal(false);
  readonly loaded = signal(false);
  readonly confirm = signal(false);
  readonly visible = signal(false);
  readonly attempted = signal(false);
  readonly phase = signal<'edit' | 'verify' | 'saved'>('edit');
  readonly restoreFocus = signal(false);

  readonly fields = form(this.model, (path) => {
    required(path.password, { message: requiredMessage });
    passwordPolicy(path.password);
    disabled(path, { when: () => this.action.busy() });
  });

  readonly showLabel = $localize`:@@authShowPassword:Show`;
  readonly hideLabel = $localize`:@@authHidePassword:Hide`;
  readonly passwordLabel = $localize`:@@authNewPassword:New password`;
  readonly policy = $localize`:@@authPasswordPolicy:Use 12–128 characters. You can use spaces and phrases.`;
  readonly confirmationTitle = $localize`:@@authPasswordConfirmTitle:Confirm your identity`;
  readonly confirmationDescription = $localize`:@@authPasswordConfirmDescription:Confirm it’s you, then enter your new password.`;

  save(event: Event): void {
    event.preventDefault();

    if (this.phase() !== 'edit') {
      return;
    }

    this.attempted.set(true);
    void submit(this.fields, {
      action: async () => this.action.run(() => this.persist(), { name: 'save' }),
      onInvalid: focusInvalid,
    });
  }

  cancelVerification(): void {
    this.fields().reset({ password: '' });
    this.attempted.set(false);
    this.visible.set(false);
    this.phase.set('edit');
    this.restoreFocus.set(true);
  }

  editAgain(): void {
    if (this.phase() !== 'saved' || this.action.busy()) {
      return;
    }

    this.action.reset();
    this.confirm.set(false);
    this.restoreFocus.set(true);
    this.phase.set('edit');
  }

  remove(): void {
    void this.action.run(
      async () => {
        const result = await this.api.remove();

        this.confirm.set(false);

        await this.session.load(true);

        if (!this.session.full()) {
          await this.navigation.complete();

          return;
        }

        this.exists.set(false);
        this.action.setNotice(
          result?.notificationSent === false
            ? $localize`:@@authNotificationFailed:Saved, but we couldn't send the notice email.`
            : $localize`:@@authPasswordRemoved:Password removed.`,
        );
      },
      { name: 'remove' },
    );
  }

  protected togglePasswordVisibility(): void {
    this.visible.update((value) => !value);
  }

  protected cancelRemoval(trigger: HTMLButtonElement): void {
    this.confirm.set(false);
    trigger.focus();
  }

  protected toggleRemovalConfirmation(): void {
    this.confirm.update((value) => !value);
  }

  private async persist(): Promise<void> {
    if (!this.session.full() || this.session.user()?.id !== this.owner) {
      this.cancelVerification();

      throw new DOMException('Cancelled', 'AbortError');
    }

    try {
      const cancellation = this.session.cancellation();
      const result = await this.api.save(this.model().password, this.exists());

      if (cancellation.aborted || !this.session.full() || this.session.user()?.id !== this.owner) {
        this.cancelVerification();

        throw new DOMException('Cancelled', 'AbortError');
      }

      this.exists.set(true);
      this.fields().reset({ password: '' });
      this.attempted.set(false);
      this.visible.set(false);
      this.phase.set('saved');
      this.action.setNotice(
        result.notificationSent === false
          ? $localize`:@@authNotificationFailed:Saved, but we couldn't send the notice email.`
          : '',
      );
    } catch (error) {
      if (
        error instanceof HttpErrorResponse &&
        error.error?.error === 'reauthentication_required' &&
        this.session.full()
      ) {
        this.cancelVerification();
        this.phase.set('verify');
      } else {
        this.phase.set('edit');
        this.restoreFocus.set(false);

        throw error;
      }
    }
  }

  private readonly initialize = afterNextRender(
    () =>
      void this.action.run(
        async () => {
          const methods = await this.methods.list();

          this.exists.set(methods.password);
          this.loaded.set(true);
        },
        { name: 'load' },
      ),
  );

  private readonly protectDraft = effect((onCleanup) => {
    const cancellation = this.session.cancellation();

    if (!this.session.full() || this.session.user()?.id !== this.owner) {
      untracked(() => this.cancelVerification());
    }

    const clear = () => this.cancelVerification();

    cancellation.addEventListener('abort', clear, { once: true });
    onCleanup(() => cancellation.removeEventListener('abort', clear));
  });
}
