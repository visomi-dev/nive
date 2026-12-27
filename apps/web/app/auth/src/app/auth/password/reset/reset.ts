import { Component, inject, linkedSignal, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { form, FormField, required, pattern, disabled, submit } from '@angular/forms/signals';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text, Link, Alert, Field, Input, PinInput, Select } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { ResendCode } from '@nive/web-angular/auth/shared/resend/resend';
import { codeLength, codeMessage, requiredMessage, focusInvalid } from '@nive/web-angular/auth/shared/form-errors';
import type { Factor } from '@nive/web-angular/auth/session/models';
import { Passwords } from '@nive/web-angular/auth/password/passwords';
import { passwordPolicy } from '@nive/web-angular/auth/password/validation';

@Component({
  selector: 'app-password-reset',
  imports: [
    NavigationHeading,
    Button,
    Heading,
    Text,
    Link,
    Alert,
    Field,
    Input,
    PinInput,
    Select,
    FormField,
    RouterLink,
    AuthFeedback,
    ResendCode,
  ],
  providers: [Action, AuthHttp, Passwords],
  templateUrl: './reset.html',
})
export class PasswordReset {
  private readonly passwords = inject(Passwords);

  protected readonly navigation = inject(AuthNavigation);

  readonly journey = inject(Journey);
  readonly action = inject(Action);

  private readonly initialFactor = () => (this.authenticatorRequired() ? 'totp' : 'none');
  readonly model = linkedSignal(() => ({ code: '', password: '', kind: this.initialFactor(), factor: '' }));
  readonly attempted = signal(false);
  readonly done = signal(false);
  readonly visible = signal(false);

  readonly fields = form(
    this.model,
    (path) => {
      required(path.code, { message: requiredMessage });
      pattern(path.code, /^\d{6}$/, { message: codeMessage });
      required(path.password, { message: requiredMessage });
      passwordPolicy(path.password);
      required(path.factor, { when: () => this.model().kind !== 'none', message: requiredMessage });
      pattern(path.factor, /^\d{6}$/, { when: () => this.model().kind === 'totp', message: codeMessage });
      disabled(path, { when: () => this.action.busy() });
    },
    { name: 'password-reset' },
  );

  readonly codeLength = codeLength;
  readonly codeLabel = $localize`:@@authEmailCode:Email verification code`;
  readonly showLabel = $localize`:@@authShowPassword:Show`;
  readonly hideLabel = $localize`:@@authHidePassword:Hide`;
  readonly passwordLabel = $localize`:@@authNewPassword:New password`;
  readonly factorLabel = $localize`:@@authAdditionalCode:Additional verification`;
  readonly policy = $localize`:@@authPasswordPolicy:Use 12–128 characters, with spaces if you like.`;

  save(event: Event): void {
    event.preventDefault();
    this.fields.factor().value.update((value) => value.replaceAll(/\s/g, ''));
    this.attempted.set(true);
    void submit(this.fields, {
      action: async () =>
        this.action.run(
          async () => {
            const pending = this.journey.challenge();

            if (pending?.purpose !== 'reset') {
              return;
            }

            const value = this.model();
            const factor =
              value.kind === 'none' ? undefined : { kind: value.kind as Factor['kind'], code: value.factor };

            try {
              const result = await this.passwords.completeReset(pending.flowId, value.code, value.password, factor);

              this.journey.clear();
              this.done.set(true);

              if (!result.notificationSent) {
                this.action.setNotice(
                  $localize`:@@authNotificationFailed:Saved, but we couldn't send the notice email.`,
                );
              }
            } finally {
              this.fields().reset({ ...this.model(), password: '', code: '', factor: '' });
              this.attempted.set(false);
            }
          },
          { name: 'save' },
        ),
      onInvalid: focusInvalid,
    });
  }

  protected readonly authenticatorRequired = () => this.journey.challenge()?.factor === 'totp';

  protected togglePasswordVisibility(): void {
    this.visible.update((value) => !value);
  }

  protected changeFactor(): void {
    this.fields.factor().reset('');
  }
}
