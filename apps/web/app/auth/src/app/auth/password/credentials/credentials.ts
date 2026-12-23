import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { Component, afterNextRender, inject, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { disabled, email, form, FormField, required, submit } from '@angular/forms/signals';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text, Link, Field, Input } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { emailMessage, requiredMessage, focusInvalid } from '@nive/web-angular/auth/shared/form-errors';
import { Passwords } from '@nive/web-angular/auth/password/passwords';
import { passwordPolicy } from '@nive/web-angular/auth/password/validation';
import { Passkeys } from '@nive/web-angular/auth/passkeys/passkeys';

@Component({
  selector: 'app-password-credentials',
  imports: [
    NavigationHeading,
    WelcomeArt,
    Button,
    Heading,
    Text,
    Link,
    Field,
    Input,
    FormField,
    RouterLink,
    AuthFeedback,
  ],
  providers: [Action, AuthHttp, Passwords, Passkeys],
  templateUrl: './credentials.html',
})
export class PasswordCredentials {
  private readonly route = inject(ActivatedRoute);
  private readonly passwords = inject(Passwords);
  private readonly passkeys = inject(Passkeys);
  private readonly journey = inject(Journey);
  private readonly router = inject(Router);

  readonly navigation = inject(AuthNavigation);
  readonly action = inject(Action);

  readonly model = signal({ email: '', password: '' });
  readonly visible = signal(false);
  readonly attempted = signal(false);

  readonly signup = this.route.snapshot.data['signup'] === true;

  readonly fields = form(this.model, (path) => {
    required(path.email, { message: requiredMessage });
    email(path.email, { message: emailMessage });
    required(path.password, { message: requiredMessage });

    if (this.signup) {
      passwordPolicy(path.password);
    }

    disabled(path, { when: () => this.action.busy() });
  });

  readonly title = this.signup
    ? $localize`:@@authPasswordSignUpTitle:Create your account`
    : $localize`:@@authPasswordSignInTitle:Sign in with a password`;
  readonly description = this.signup
    ? $localize`:@@authPasswordSignupDescription:Choose a password, then verify your email.`
    : $localize`:@@authPasswordSigninDescription:Enter your password first. Then we’ll ask for a verification code.`;
  readonly emailLabel = $localize`:@@authEmail:Email address`;
  readonly passwordLabel = $localize`:@@authPassword:Password`;
  readonly policy = $localize`:@@authPasswordPolicy:Use 12–128 characters. You can use spaces and phrases.`;
  readonly showLabel = $localize`:@@authShowPassword:Show`;
  readonly hideLabel = $localize`:@@authHidePassword:Hide`;
  readonly createLabel = $localize`:@@authCreateAccount:Create an account`;
  readonly signInLabel = $localize`:@@authSignIn:Sign in`;

  send(event: Event): void {
    event.preventDefault();
    this.attempted.set(true);
    void submit(this.fields, {
      action: async () =>
        this.action.run(
          async () => {
            this.passkeys.cancel();
            const { email: address, password } = this.model();

            try {
              if (this.signup) {
                const registration = await this.passwords.signup(address, password);

                this.journey.recordSignup(registration);
                this.journey.start('email', { flowId: registration.flowId, expiresAt: registration.expiresAt });
              } else {
                const pending = await this.passwords.signin(address, password);

                this.journey.start('password', pending);
              }

              await this.router.navigate([this.signup ? '/auth/verify-email' : '/auth/sign-in/verify'], {
                queryParams: this.navigation.returnQuery(),
              });
            } finally {
              this.fields.password().reset('');
              this.attempted.set(false);
            }
          },
          { name: 'send' },
        ),
      onInvalid: focusInvalid,
    });
  }

  protected togglePasswordVisibility(): void {
    this.visible.update((value) => !value);
  }

  private readonly initialize = afterNextRender(() => {
    if (!this.signup) {
      void this.passkeys
        .authenticate(true)
        .then(() => this.navigation.complete())
        .catch(() => undefined);
    }
  });
}
