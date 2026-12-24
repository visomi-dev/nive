import { BrandMark } from '@nive/web-angular/shared/brand-mark/brand-mark';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import type { ElementRef } from '@angular/core';
import { Component, DestroyRef, computed, afterNextRender, inject, signal, viewChild } from '@angular/core';
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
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
} from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { Session } from '@nive/web-angular/auth/session/session';
import { Logout } from '@nive/web-angular/auth/session/logout';
import { SignInRequired } from '@nive/web-angular/auth/shared/sign-in-required/sign-in-required';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';
import { LanguageSwitcher } from '@nive/web-angular/i18n/language-switcher/language-switcher';
import { PrivacyLink } from '@nive/web-angular/observability/privacy-link/privacy-link';

import { pinRecoveryCompletion, type PinRecoveryCompletion } from '../../vault/vault-navigation';
import { ExampleVaultPairingNotices } from '../../db/example-vault-pairing-notices';
import { vaultReviewParams } from '../../db/vault-contracts';
import { DatabaseHttp } from '../../shared/db/http';
import { VaultSession } from '../../shared/vault/vault-session';
import type { VaultWorkspace } from '../../db/vault-workspace';
import { needsVaultReturn, VaultReturnScreen } from '../../vault/unlock/vault-return-screen';
import { VaultSyncIndicator } from '../../shared/vault/vault-sync-indicator/vault-sync-indicator';

type VaultReturnView = {
  returnVault?: () => VaultWorkspace | null;
  returnPending?: () => boolean;
  focusAfterVaultReturn?: () => void;
};

@Component({
  selector: 'app-authenticated-layout',
  imports: [
    AuthShell,
    BrandMark,
    SignInRequired,
    PrivacyLink,
    VaultSyncIndicator,
    VaultReturnScreen,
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

  private readonly returnView = signal<VaultReturnView | null>(null);

  private readonly desktopAccount = viewChild<ElementRef<HTMLElement>>('desktopAccount');

  protected readonly vaultPairings = inject(ExampleVaultPairingNotices);
  protected readonly vault = inject(VaultSession);
  protected readonly links = inject(SurfaceLinks);

  protected readonly mobileMenu = viewChild(Dialog);

  protected readonly sidebarCompact = signal(false);
  protected readonly accountOpen = signal(false);

  protected readonly returnVault = computed(() => this.returnView()?.returnVault?.() ?? null);
  protected readonly vaultPending = computed(() => this.returnView()?.returnPending?.() ?? false);
  protected readonly vaultWaiting = computed(() => {
    const workspace = this.returnVault();

    return workspace !== null && this.vaultPending() && !workspace.canResumePersonal();
  });
  protected readonly vaultLocked = computed(() => {
    const workspace = this.returnVault();

    return workspace !== null && !this.vaultPending() && needsVaultReturn(workspace);
  });

  readonly session = inject(Session);
  protected readonly workspaceOwner = computed(() => {
    if (this.session.full()) {
      return this.session.user()?.id;
    }

    const route = this.router.lastSuccessfulNavigation()?.finalUrl?.root.children['primary']?.segments[0]?.path;

    return route === 'personal' ? this.session.offlineOwnerId?.() : undefined;
  });
  protected readonly pinReset = computed(() => {
    const info = this.router.lastSuccessfulNavigation()?.extras.info as PinRecoveryCompletion | undefined;

    return this.session.full() ? info?.[pinRecoveryCompletion] : undefined;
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
  protected readonly canLockVault = computed(() =>
    this.vault.knownBindings().some((binding) => this.vault.canResume(binding)),
  );

  protected readonly primaryItems: readonly { path: string; label: string; mobileLabel?: string; icon: string }[] = [
    { path: '/home', label: $localize`:@@authHome:Home`, icon: 'M3 10 12 3l9 7v11h-6v-7H9v7H3Z' },
    {
      path: '/personal',
      label: $localize`:@@personalFinanceTitle:Personal finances`,
      mobileLabel: $localize`:@@personalNavLabel:Personal`,
      icon: 'M3 4v16h18M7 16v-4m5 4V8m5 8V5',
    },
    {
      path: '/household',
      label: $localize`:@@householdTitle:Household`,
      icon: 'M2 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2m6 0v-2a4 4 0 0 0-3-3.9M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm4-4a4 4 0 0 1 0 8',
    },
    {
      path: '/vault',
      label: $localize`:@@vaultDemoTitle:Vault`,
      icon: 'M4 5h16v14H4zM8 5v14m8-7h.01M12 12h.01',
    },
  ];
  protected readonly workspaceItems = this.primaryItems;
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

  protected activateView(view: VaultReturnView | null): void {
    this.returnView.set(view);
  }

  protected restoreVaultFocus(): void {
    this.returnView()?.focusAfterVaultReturn?.();
  }

  protected accountToggle(event: ToggleEvent): void {
    this.accountOpen.set(event.newState === 'open');
  }

  protected closeAccount(desktop: boolean): void {
    if (desktop) {
      this.desktopAccount()?.nativeElement.hidePopover?.();
    } else {
      this.mobileMenu()?.close();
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
        this.mobileMenu()?.close();
      } else {
        this.desktopAccount()?.nativeElement.hidePopover?.();
      }
    };

    media.addEventListener('change', close);
    this.destroyRef.onDestroy(() => media.removeEventListener('change', close));
  });
}
