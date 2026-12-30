import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Action } from '@nive/web-angular/auth/shared/action';
import { Session, isAdminSession } from '@nive/web-angular/auth/session/session';
import { LanguageSwitcher } from '@nive/web-angular/i18n/language-switcher/language-switcher';
import { PrivacyLink } from '@nive/web-angular/observability/privacy-link/privacy-link';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { Heading, Link, ThemeSwitcher } from '@nive/web-angular/ui';

import { PushPreference } from '../notifications/push-preference/push-preference';
import { WorkspaceBackLink } from '../shared/workspace-back-link';
import { VaultSignOut } from '../shared/vault/vault-sign-out';

const titles = {
  index: $localize`:@@shellMenu:Menu`,
  account: $localize`:@@menuAccount:Your account`,
  preferences: $localize`:@@menuPreferences:Preferences`,
  help: $localize`:@@menuHelp:Help and privacy`,
};

@Component({
  selector: 'app-menu',
  imports: [
    WorkspaceBackLink,
    NgTemplateOutlet,
    Heading,
    Link,
    NavigationHeading,
    RouterLink,
    LanguageSwitcher,
    ThemeSwitcher,
    PushPreference,
    PrivacyLink,
  ],
  templateUrl: './menu.html',
  styleUrl: './menu.css',
})
export class Menu {
  protected readonly action = inject(Action);
  protected readonly signOut = inject(VaultSignOut);
  protected readonly links = inject(SurfaceLinks);
  protected readonly session = inject(Session);

  protected readonly items = computed(() => [
    {
      path: '/welcome/agent',
      label: $localize`:@@menuAssistant:Your AI assistant`,
      icon: 'M12 2c0 6-4 10-10 10 6 0 10 4 10 10 0-6 4-10 10-10-6 0-10-4-10-10Z',
    },
    {
      path: '/menu/security',
      label: $localize`:@@authSecurity:Security`,
      icon: 'm12 2 8 4v6c0 5-5 8-8 10-3-2-8-5-8-10V6Zm-3 10 2 2 4-4',
    },
    ...(isAdminSession(this.session)
      ? [
          {
            path: '/admin/observability',
            label: $localize`:@@observabilityTitle:Observability`,
            icon: 'M3 3v18h18M7 13l4-4 4 4 5-6',
          },
        ]
      : []),
    {
      path: '/menu/account',
      label: titles.account,
      icon: 'M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
    },
    {
      path: '/menu/preferences',
      label: titles.preferences,
      icon: 'M3 7h7m4 0h7M3 17h10m4 0h4M10 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0Zm3 10a2 2 0 1 0 4 0 2 2 0 1 0-4 0Z',
    },
    {
      path: '/menu/help',
      label: titles.help,
      icon: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Zm-13-3a3 3 0 1 1 4 3c-1 1-1 1-1 2m0 3h.01',
    },
  ]);

  protected readonly section = (inject(ActivatedRoute).snapshot.data['menuSection'] ?? 'index') as keyof typeof titles;
  protected readonly title = titles[this.section];
  protected readonly accountItems = [
    { path: '/account', label: $localize`:@@menuEmail:Email` },
    { path: '/security/password', label: $localize`:@@authPassword:Password` },
    { path: '/security/sessions', label: $localize`:@@authSessions:Sessions` },
    { path: '/vault/passkeys', label: $localize`:@@accountPasskey:Passkey` },
    { path: '/security/google', label: 'Google' },
    { path: '/security/totp', label: $localize`:@@menuTwoStep:Two-step verification` },
  ];
}
