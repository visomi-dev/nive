import { Component, inject, linkedSignal, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { form, FormField, required, pattern, disabled, submit } from '@angular/forms/signals';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text, Link, Alert, Field, Input, PinInput, Select } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { ResendCode } from '@nive/web-angular/auth/shared/resend/resend';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { codeLength, codeMessage, requiredMessage, focusInvalid } from '@nive/web-angular/auth/shared/form-errors';
import type { Factor } from '@nive/web-angular/auth/session/models';

import { Recovery } from '../recovery';

@Component({
  selector: 'app-recovery-verify',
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
  providers: [Action, AuthHttp, Recovery],
  templateUrl: './verify.html',
})
export class RecoveryVerify {
  private readonly api = inject(Recovery);

  protected readonly navigation = inject(AuthNavigation);

  readonly journey = inject(Journey);
  readonly action = inject(Action);

  private readonly initialFactor = () => (this.authenticatorRequired() ? 'totp' : 'none');
  readonly model = linkedSignal(() => ({ code: '', kind: this.initialFactor(), factor: '' }));
  readonly attempted = signal(false);

  readonly fields = form(
    this.model,
    (path) => {
      required(path.code, { message: requiredMessage });
      pattern(path.code, /^\d{6}$/, { message: codeMessage });
      required(path.factor, { when: () => this.model().kind !== 'none', message: requiredMessage });
      pattern(path.factor, /^\d{6}$/, { when: () => this.model().kind === 'totp', message: codeMessage });
      disabled(path, { when: () => this.action.busy() });
    },
    { name: 'recovery' },
  );

  readonly codeLength = codeLength;
  readonly emailLabel = $localize`:@@authEmailCode:Email verification code`;
  readonly factorLabel = $localize`:@@authAdditionalCode:Additional verification`;

  verify(event: Event): void {
    event.preventDefault();
    this.fields.factor().value.update((value) => value.replaceAll(/\s/g, ''));
    this.attempted.set(true);
    void submit(this.fields, {
      action: async () =>
        this.action.run(
          async () => {
            const pending = this.journey.challenge();

            if (pending?.purpose !== 'recovery') {
              return;
            }

            const value = this.model();

            try {
              const result = await this.api.verify(
                pending.flowId,
                value.code,
                value.kind === 'none' ? undefined : { kind: value.kind as Factor['kind'], code: value.factor },
              );

              try {
                await this.navigation.complete(result);
              } finally {
                this.journey.clearAfterNavigation();
              }
            } finally {
              this.fields().reset({ ...this.model(), code: '', factor: '' });
              this.attempted.set(false);
            }
          },
          { name: 'verify' },
        ),
      onInvalid: focusInvalid,
    });
  }

  protected readonly authenticatorRequired = () => this.journey.challenge()?.factor === 'totp';

  protected changeFactor(): void {
    this.fields.factor().reset('');
  }
}
