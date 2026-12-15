import type { ElementRef } from '@angular/core';
import { Component, DestroyRef, computed, afterNextRender, inject, signal, viewChild } from '@angular/core';
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';

import {
  Alert,
  AppShell,
  Sidebar,
  Topbar,
  NavItem,
  Navbar,
  Button,
  Link,
  ThemeSwitcher,
  Dialog,
  Avatar,
  Card,
  Disclosure,
} from '../../ui';
import { AuthHttp } from '../../auth/shared/http';
import { Action } from '../../auth/shared/action';
import { AuthFeedback } from '../../auth/shared/feedback/feedback';
import { isAdminSession, Session } from '../../auth/session/session';
import { Logout } from '../../auth/session/logout';
import { AuthNavigation } from '../../auth/shared/navigation';
import { VaultSyncIndicator } from '../../shared/vault/vault-sync-indicator/vault-sync-indicator';
import { VaultSession } from '../../shared/vault/vault-session';
import { DatabaseHttp } from '../../shared/db/http';
import { LanguageSwitcher } from '../../i18n/language-switcher/language-switcher';
import { BrowserPrivacy } from '../../observability/browser-privacy/browser-privacy';
import { ConsentNotice } from '../../observability/consent-notice/consent-notice';
import { PrivacyLink } from '../../observability/privacy-link/privacy-link';
import { vaultReviewParams } from '../../db/vault-contracts';
import { ExampleVaultPairingNotices } from '../../db/example-vault-pairing-notices';

@Component({
  selector: 'app-authenticated-layout',
  imports: [
    BrowserPrivacy,
    ConsentNotice,
    PrivacyLink,
    VaultSyncIndicator,
    AppShell,
    Sidebar,
    Topbar,
    NavItem,
    Navbar,
    Button,
    Link,
    Alert,
    RouterLink,
    RouterLinkActive,
    RouterOutlet,
    ThemeSwitcher,
    Avatar,
    Card,
    Disclosure,
    NgTemplateOutlet,
    LanguageSwitcher,
    AuthFeedback,
    Dialog,
  ],
  providers: [Action, AuthHttp, Logout, DatabaseHttp, ExampleVaultPairingNotices],
  templateUrl: './authenticated-layout.html',
  styleUrl: './authenticated-layout.css',
})
export class AuthenticatedLayout {
  private readonly signOut = inject(Logout);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);

  private readonly mobileMenu = viewChild.required(Dialog);

  private readonly desktopAccount = viewChild.required<ElementRef<HTMLElement>>('desktopAccount');

  protected readonly vaultPairings = inject(ExampleVaultPairingNotices);
  protected readonly vault = inject(VaultSession);

  protected readonly sidebarCompact = signal(false);
  protected readonly accountOpen = signal(false);

  readonly session = inject(Session);

  protected readonly workspaceOwner = computed(() => {
    if (this.session.full()) {
      return this.session.user()?.id;
    }

    const route = this.router.lastSuccessfulNavigation()?.finalUrl?.root.children['primary']?.segments[0]?.path;

    return route === 'personal' ? this.session.offlineOwnerId?.() : undefined;
  });
  protected readonly accountEmail = computed(() => this.session.user()?.email ?? '');
  protected readonly accountInitials = computed(() => {
    const mailbox = this.accountEmail().split(/[+@]/, 1)[0];
    const [first = '', second] = mailbox.split(/[._-]+/).filter(Boolean);

    return (first.charAt(0) + (second?.charAt(0) ?? first.charAt(1))).toUpperCase();
  });
  protected readonly accountRouteActive = computed(() => {
    const path = this.router.lastSuccessfulNavigation()?.finalUrl?.root.children['primary']?.segments[0]?.path;

    return path === 'account' || path === 'security';
  });
  protected readonly vaultPageActive = computed(() => {
    const segments = this.router.lastSuccessfulNavigation()?.finalUrl?.root.children['primary']?.segments;

    return segments?.length === 1 && segments[0]?.path === 'vault';
  });
  protected readonly canLockVault = computed(() =>
    this.vault.knownBindings().some((binding) => this.vault.canResume(binding)),
  );

  protected readonly primaryItems = [
    { path: '/home', label: $localize`:@@authHome:Home`, icon: 'M3 10 12 3l9 7v11h-6v-7H9v7H3Z' },
    {
      path: '/personal',
      label: $localize`:@@personalFinanceTitle:Personal finances`,
      icon: 'M3 4v16h18M7 16v-4m5 4V8m5 8V5',
    },
    {
      path: '/household',
      label: $localize`:@@householdTitle:Household`,
      icon: 'M3 11l9-7 9 7v9H3zM9 20v-5h6v5',
    },
    {
      path: '/vault',
      label: $localize`:@@vaultDemoTitle:Vault`,
      icon: 'M4 5h16v14H4zM8 5v14m8-7h.01M12 12h.01',
    },
  ] as const;
  protected readonly workspaceItems = computed(() => {
    if (!isAdminSession(this.session)) {
      return this.primaryItems;
    }

    return [
      ...this.primaryItems,
      {
        path: '/admin/observability',
        label: $localize`:@@observabilityTitle:Observability`,
        icon: 'M3 12h4l3-7 4 14 3-7h4',
      },
    ];
  });

  protected readonly vaultReviewParams = vaultReviewParams;
  protected readonly signOutLabel = $localize`:@@authSignOut:Sign out`;
  protected readonly expandSidebar = $localize`:@@shellExpandSidebar:Expand sidebar`;
  protected readonly collapseSidebar = $localize`:@@shellCollapseSidebar:Collapse sidebar`;
  protected readonly securityItems = [
    { path: '/security/passkeys', label: $localize`:@@authPasskeys:Passkeys` },
    { path: '/security/password', label: $localize`:@@authPassword:Password` },
    { path: '/security/sessions', label: $localize`:@@authSessions:Sessions` },
  ];
  protected readonly accountMenu = $localize`:@@shellAccountMenu:Account menu`;

  readonly navigation = inject(AuthNavigation);
  readonly action = inject(Action);

  logout(): void {
    void this.signOut.run({
      clearFlowState: () => this.navigation.clearNotification(),
      checkSessionOnFailure: true,
    });
  }

  protected accountToggle(event: ToggleEvent): void {
    this.accountOpen.set(event.newState === 'open');
  }

  protected closeAccount(desktop: boolean): void {
    if (desktop) {
      this.desktopAccount().nativeElement.hidePopover?.();
    } else {
      this.mobileMenu().close();
    }
  }

  protected toggleSidebar(): void {
    this.sidebarCompact.update((compact) => !compact);
  }

  private readonly closeDesktopMenu = afterNextRender(() => {
    const media = this.document.defaultView?.matchMedia?.('(min-width: 1024px)');

    if (!media) {
      return;
    }

    const close = () => {
      if (media.matches) {
        this.mobileMenu().close();
      } else {
        this.desktopAccount().nativeElement.hidePopover?.();
      }
    };

    media.addEventListener('change', close);
    this.destroyRef.onDestroy(() => media.removeEventListener('change', close));
  });
}
