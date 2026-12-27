import { Component, DestroyRef, afterNextRender, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { form, FormField, required, disabled, submit } from '@angular/forms/signals';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { LoadingSkeleton, Button, LinkButton, Heading, Text, Link, Field, Input, Card } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Session } from '@nive/web-angular/auth/session/session';
import { Methods } from '@nive/web-angular/auth/session/methods';
import { ChangeConfirmation } from '@nive/web-angular/auth/shared/change-proof/confirmation';
import {
  ChangeProof,
  changeProofError,
  confirmationExpired,
  type ConfirmedChange,
} from '@nive/web-angular/auth/shared/change-proof/change-proof';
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
    ChangeConfirmation,
  ],
  providers: [Action, AuthHttp, Passwords, Methods, ChangeProof],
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

  protected readonly proof = inject(ChangeProof);

  protected readonly authorized = signal<ConfirmedChange | null>(null);

  readonly action = inject(Action);

  readonly exists = signal(false);
  readonly loaded = signal(false);
  readonly confirm = signal(false);
  readonly visible = signal(false);
  readonly attempted = signal(false);
  readonly phase = signal<'edit' | 'password' | 'saved'>('edit');
  readonly restoreFocus = signal(false);

  readonly fields = form(this.model, (path) => {
    required(path.password, { message: requiredMessage });
    passwordPolicy(path.password);
    disabled(path, { when: () => this.action.busy() });
  });

  readonly showLabel = $localize`:@@authShowPassword:Show`;
  readonly hideLabel = $localize`:@@authHidePassword:Hide`;
  readonly passwordLabel = $localize`:@@authNewPassword:New password`;
  readonly policy = $localize`:@@authPasswordPolicy:Use 12–128 characters, with spaces if you like.`;

  save(event: Event): void {
    event.preventDefault();

    if (!this.authorized()) {
      return;
    }

    this.attempted.set(true);
    void submit(this.fields, {
      action: async () => this.action.run(() => this.persist(), { name: 'save' }),
      onInvalid: focusInvalid,
    });
  }

  cancelVerification(): void {
    const change = this.authorized();

    this.authorized.set(null);

    if (change) {
      this.proof.cancel(change.proof);
    }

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

  protected begin(): void {
    this.action.reset();
    this.proof.begin({ action: this.exists() ? 'change-password' : 'add-password' });
  }

  protected confirmed(change: ConfirmedChange): void {
    this.restoreFocus.set(true);

    if (change.intent.action === 'remove-password') {
      this.remove(change);

      return;
    }

    this.authorized.set(change);
    this.phase.set('password');
  }

  protected requestRemoval(): void {
    this.confirm.set(false);
    this.proof.begin({ action: 'remove-password' });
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

  private remove({ proof }: ConfirmedChange): void {
    void this.action.run(
      async () => {
        const result = await this.api.remove(proof);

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

  private async persist(): Promise<void> {
    const change = this.authorized();

    if (!change || !this.session.full() || this.session.user()?.id !== this.owner) {
      this.cancelVerification();

      throw new DOMException('Cancelled', 'AbortError');
    }

    try {
      const cancellation = this.session.cancellation();
      const result = await this.api.save(
        this.model().password,
        change.intent.action === 'change-password',
        change.proof,
      );

      if (cancellation.aborted || !this.session.full() || this.session.user()?.id !== this.owner) {
        this.cancelVerification();

        throw new DOMException('Cancelled', 'AbortError');
      }

      this.authorized.set(null);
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
      if (changeProofError(error, 'change_proof_required')) {
        this.cancelVerification();
        this.action.setError(confirmationExpired, true);

        return;
      }

      throw error;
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
