import { Component, computed, inject } from '@angular/core';
import { ActivatedRoute, Router, RouterOutlet } from '@angular/router';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { SignInRequired } from '@nive/web-angular/auth/shared/sign-in-required/sign-in-required';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Session } from '@nive/web-angular/auth/session/session';
import { Alert } from '@nive/web-angular/ui';

@Component({
  selector: 'app-auth-layout',
  providers: [Journey],
  imports: [AuthShell, RouterOutlet, Alert, SignInRequired],
  templateUrl: './auth-layout.html',
})
export class AuthLayout {
  private readonly session = inject(Session);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  protected readonly sessionInterrupted = computed(() => {
    if (!this.router.lastSuccessfulNavigation() || this.route.firstChild?.snapshot.data['sessionBound'] !== true) {
      return false;
    }

    return this.session.status() !== 'ready' || !this.session.snapshot().authenticated;
  });

  readonly navigation = inject(AuthNavigation);
}
