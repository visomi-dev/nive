import { Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { Journey } from '@nive/web-angular/auth/shared/journey';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { Alert } from '@nive/web-angular/ui';

@Component({
  selector: 'app-auth-layout',
  providers: [Journey],
  imports: [AuthShell, RouterOutlet, Alert],
  templateUrl: './auth-layout.html',
})
export class AuthLayout {
  readonly navigation = inject(AuthNavigation);
}
