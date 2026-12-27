import { Component, afterNextRender, computed, inject, Injector, input, output, signal } from '@angular/core';
import { form, FormField, required, disabled, submit } from '@angular/forms/signals';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { LoadingSkeleton, Button, Heading, Text, Link, Field, Input, Disclosure } from '@nive/web-angular/ui';
import { CombinedStepUp } from '@nive/web-angular/auth/shared/combined-step-up';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { CodeEntry } from '@nive/web-angular/auth/shared/code-entry/code-entry';
import { ResendCode } from '@nive/web-angular/auth/shared/resend/resend';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { requiredMessage, focusInvalid } from '@nive/web-angular/auth/shared/form-errors';
import { Methods, type MethodsView } from '@nive/web-angular/auth/session/methods';
import { Session } from '@nive/web-angular/auth/session/session';
import type { FactorPending, Pending, SessionView } from '@nive/web-angular/auth/session/models';
import { Google } from '@nive/web-angular/auth/google/google';
import { GoogleProgress } from '@nive/web-angular/auth/google/google-progress/google-progress';
import { GoogleButton } from '@nive/web-angular/auth/google/google-button/google-button';
import { Passwords } from '@nive/web-angular/auth/password/passwords';
import { Passkeys } from '@nive/web-angular/auth/passkeys/passkeys';

type Reauthentication = (FactorPending & { method: 'password' }) | (Pending & { method: 'google'; factor: 'email' });

@Component({
  selector: 'app-reauthenticate',
  imports: [
    LoadingSkeleton,
    NavigationHeading,
    Button,
    Heading,
    Text,
    Link,
    Field,
    Input,
    Disclosure,
    FormField,
    AuthFeedback,
    CodeEntry,
    ResendCode,
    GoogleButton,
    GoogleProgress,
  ],
  providers: [Action, AuthHttp, Methods, Passkeys, Passwords, Google],
  templateUrl: './reauthenticate.html',
})
export class Reauthenticate {
  private readonly injector = inject(Injector);
  private readonly methodApi = inject(Methods);
  private readonly passkeys = inject(Passkeys);
  private readonly passwords = inject(Passwords);
  private readonly googleApi = inject(Google);
  private readonly journey = inject(Journey);

  readonly methods = signal<MethodsView | null>(null);

  protected readonly hasCombinedPasskey = computed(() => this.methods()?.passkeys.some((key) => key.combined));
  protected readonly hasLegacyPasskey = computed(() => this.methods()?.passkeys.some((key) => !key.combined));

  readonly session = inject(Session);
  protected readonly otherMethods = computed(
    () =>
      Boolean(this.methods()?.passkeys.length) ||
      (Boolean(this.methods()?.google.length) && Boolean(this.session.providers()?.google?.enabled)),
  );

  readonly navigation = inject(AuthNavigation);
  readonly action = inject(Action);

  readonly embedded = input(false);
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Kebab-case template input.
  readonly requirePasskeyOrFactor = input(false, { alias: 'require-passkey-or-factor' });
  readonly heading = input($localize`:@@authReauthTitle:Confirm it’s you`);
  readonly description = input(
    $localize`:@@authReauthDescription:You can review the change after confirming it’s you.`,
  );
  readonly completed = output<void>();
  readonly cancelled = output<void>();

  readonly pending = signal<Reauthentication | null>(null);
  readonly backup = signal(false);
  readonly visible = signal(false);
  readonly model = signal({ password: '' });
  readonly attempted = signal(false);

  readonly fields = form(this.model, (path) => {
    required(path.password, { message: requiredMessage });
    disabled(path, { when: () => this.action.busy() });
  });

  readonly showLabel = $localize`:@@authShowPassword:Show`;
  readonly hideLabel = $localize`:@@authHidePassword:Hide`;
  readonly passwordLabel = $localize`:@@authCurrentPassword:Current password`;

  cancel(): void {
    this.journey.clear();
    this.cancelled.emit();
  }

  passkey(): void {
    void this.action.run(
      async () => {
        await this.passkeys.authenticate();

        await this.complete();
      },
      { name: 'passkey' },
    );
  }

  password(event: Event): void {
    event.preventDefault();
    this.attempted.set(true);
    void submit(this.fields, {
      action: async () =>
        this.action.run(
          async () => {
            try {
              const pending = await this.passwords.startReauth(this.model().password);

              this.pending.set({ ...pending, method: 'password' });
              this.backup.set(false);
              this.journey.start('password', pending);
            } finally {
              this.fields().reset({ password: '' });
              this.attempted.set(false);
            }
          },
          { name: 'password' },
        ),
      onInvalid: focusInvalid,
    });
  }

  verify(code: string): void {
    const pending = this.pending();

    if (!pending) {
      return;
    }

    void this.action.run(
      async () => {
        if (pending.method === 'google') {
          await this.googleApi.verify(pending.flowId, code);
        } else {
          await this.passwords.completeReauth(pending.flowId, {
            kind: pending.factor === 'totp' && this.backup() ? 'recovery_code' : pending.factor,
            code,
          });
        }

        await this.complete();
      },
      { name: 'verify' },
    );
  }

  google(result: SessionView | (Pending & { factor: 'email' })): void {
    if ('access' in result) {
      void this.action.run(() => this.complete(), { name: 'provider' });
    } else {
      this.pending.set({ ...result, method: 'google' });
      this.backup.set(false);
      this.journey.start('google', result);
    }
  }

  protected combined(): void {
    void this.action.run(
      async () => {
        const returnTo = this.navigation.returnPath() ?? '/security';
        const target = /^\/(?:home|personal|household|welcome|vault)(?:[/?]|$)/.test(returnTo) ? 'vault' : 'app';

        const started = await this.injector.get(CombinedStepUp).start(returnTo, target);

        if (!started) {
          throw new Error('passkey_unavailable');
        }
      },
      { name: 'combined' },
    );
  }

  protected readonly recoveryTarget = () => this.navigation.returnPath()?.startsWith('/vault/pairing') === true;

  protected togglePasswordVisibility(): void {
    this.visible.update((value) => !value);
  }

  protected switchVerificationMethod(): void {
    this.backup.update((value) => !value);
  }

  private async complete(): Promise<void> {
    if (this.embedded()) {
      this.journey.clear();
      this.completed.emit();

      return;
    }

    try {
      const navigated = await this.navigation.complete();

      if (!navigated) {
        throw new Error('navigation_cancelled');
      }
    } finally {
      this.journey.clearAfterNavigation();
    }
  }

  private readonly initialize = afterNextRender(
    () =>
      void this.action.run(
        async () => {
          const methods = await this.methodApi.list();

          await this.session.loadProviders();

          this.methods.set(methods);
        },
        { name: 'load' },
      ),
  );
}
