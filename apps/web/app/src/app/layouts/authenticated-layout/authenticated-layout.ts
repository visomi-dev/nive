import { BrandMark } from '@nive/web-angular/shared/brand-mark/brand-mark';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { Component, computed, inject } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { Logout } from '@nive/web-angular/auth/session/logout';
import { Session, isAdminSession } from '@nive/web-angular/auth/session/session';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { SignInRequired } from '@nive/web-angular/auth/shared/sign-in-required/sign-in-required';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { LanguageSwitcher } from '@nive/web-angular/i18n/language-switcher/language-switcher';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { AppShell, Button, Link, ThemeSwitcher } from '@nive/web-angular/ui';

@Component({
  selector: 'app-authenticated-layout',
  imports: [
    AuthShell,
    BrandMark,
    SignInRequired,
    AppShell,
    RouterLink,
    RouterLinkActive,
    RouterOutlet,
    AuthFeedback,
    LanguageSwitcher,
    Button,
    Link,
    ThemeSwitcher,
  ],
  providers: [Action, AuthHttp, Logout],
  templateUrl: './authenticated-layout.html',
})
export class AuthenticatedLayout {
  private readonly navigation = inject(AuthNavigation);
  private readonly logout = inject(Logout);
  private readonly session = inject(Session);

  protected readonly links = inject(SurfaceLinks);
  protected readonly action = inject(Action);

  protected readonly owner = computed(() => (this.session.full() ? this.session.user()?.id : undefined));

  protected readonly isAdmin = () => isAdminSession(this.session);

  protected signOut(): void {
    void this.logout.run({
      clearFlowState: () => this.navigation.clearNotification(),
      checkSessionOnFailure: true,
      queueBeforeReady: true,
    });
  }
}
