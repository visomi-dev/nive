import { BrandMark } from '@nive/web-angular/shared/brand-mark/brand-mark';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { Component, computed, inject, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { PRIMARY_OUTLET, Router, RouterLink, RouterOutlet } from '@angular/router';
import { Alert, AppShell, Sidebar, Topbar, NavItem, Navbar, Button, Link } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { Session } from '@nive/web-angular/auth/session/session';
import { Logout } from '@nive/web-angular/auth/session/logout';
import { SignInRequired } from '@nive/web-angular/auth/shared/sign-in-required/sign-in-required';
import { AuthNavigation } from '@nive/web-angular/auth/shared/navigation';

import { pinRecoveryCompletion, type PinRecoveryCompletion } from '../../vault/vault-navigation';
import { HomeOpening } from '../../home/opening/home-opening';
import { ExampleVaultPairingNotices } from '../../db/example-vault-pairing-notices';
import { DatabaseHttp } from '../../shared/db/http';
import { VaultSession } from '../../shared/vault/vault-session';
import { VaultSignOut } from '../../shared/vault/vault-sign-out';
import type { VaultWorkspace } from '../../db/vault-workspace';
import { needsVaultReturn, VaultReturnScreen } from '../../vault/unlock/vault-return-screen';
import { VaultSyncIndicator } from '../../shared/vault/vault-sync-indicator/vault-sync-indicator';

type RoutedView = {
  returnVault?: () => VaultWorkspace | null;
  returnPending?: () => boolean;
  focusAfterVaultReturn?: () => void;
  hideAppNavigation?: () => boolean;
  syncNotice?: () => string;
  hidePairingNotices?: () => boolean;
  showVaultSync?: () => boolean;
};

@Component({
  selector: 'app-authenticated-layout',
  imports: [
    AuthShell,
    BrandMark,
    SignInRequired,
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
    RouterOutlet,
    NgTemplateOutlet,
    AuthFeedback,
  ],
  providers: [Action, AuthHttp, Logout, VaultSignOut, DatabaseHttp, ExampleVaultPairingNotices],
  host: { '[attr.inert]': "opening.carried() && opening.pending() ? '' : null" },
  templateUrl: './authenticated-layout.html',
  styleUrl: './authenticated-layout.css',
})
export class AuthenticatedLayout {
  private readonly signOut = inject(VaultSignOut);
  private readonly router = inject(Router);
  private readonly vault = inject(VaultSession);

  private readonly returnView = signal<RoutedView | null>(null);

  private readonly segments = computed(
    () => this.router.lastSuccessfulNavigation()?.finalUrl?.root.children[PRIMARY_OUTLET]?.segments,
  );

  protected readonly opening = inject(HomeOpening);

  protected readonly entryLockVersion = signal(0);
  protected readonly sidebarCompact = signal(false);

  protected readonly destination = computed(() => {
    const segments = this.segments();
    const path = segments?.[0]?.path;

    if (path === 'vault' || path === 'menu' || (path === 'welcome' && segments?.[1]?.path === 'agent')) {
      return '/menu';
    }

    return `/${path ?? ''}`;
  });
  protected readonly setup = computed(
    () =>
      (this.segments()?.[0]?.path === 'welcome' && this.segments()?.length === 1) ||
      this.returnView()?.hideAppNavigation?.() === true,
  );
  protected readonly showVaultSync = computed(() => this.returnView()?.showVaultSync?.() ?? true);
  protected readonly returnVault = computed(() => this.returnView()?.returnVault?.() ?? null);
  protected readonly vaultPending = computed(() => this.returnView()?.returnPending?.() ?? false);
  protected readonly vaultWaiting = computed(() => {
    const workspace = this.returnVault();

    return workspace !== null && this.vaultPending() && (workspace.household || !workspace.canResumePersonal());
  });
  protected readonly vaultLocked = computed(() => {
    const workspace = this.returnVault();

    return workspace !== null && !this.vaultPending() && needsVaultReturn(workspace);
  });
  protected readonly frameHidden = computed(() => this.vaultWaiting() || this.vaultLocked());
  protected readonly hidePairingNotices = computed(() => this.returnView()?.hidePairingNotices?.() === true);
  protected readonly syncNotice = computed(() => this.returnView()?.syncNotice?.() ?? '');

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

  protected readonly primaryItems = [
    { path: '/home', label: $localize`:@@authHome:Home`, icon: 'M3 10 12 3l9 7v11h-6v-7H9v7H3Z' },
    {
      path: '/personal',
      label: $localize`:@@personalNavLabel:Personal`,
      icon: 'M4 7h15v13H4zM4 7l12-4 2 4m1 5h-5v4h5',
    },
    {
      path: '/household',
      label: $localize`:@@householdTitle:Household`,
      icon: 'M2 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2m6 0v-2a4 4 0 0 0-3-3.9M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm4-4a4 4 0 0 1 0 8',
    },
    { path: '/menu', label: $localize`:@@shellMenu:Menu`, icon: 'M4 6h16M4 12h16M4 18h16' },
  ];
  protected readonly expandSidebar = $localize`:@@shellExpandSidebar:Expand sidebar`;
  protected readonly collapseSidebar = $localize`:@@shellCollapseSidebar:Collapse sidebar`;

  readonly navigation = inject(AuthNavigation);
  readonly action = inject(Action);

  logout(): void {
    void this.signOut.run();
  }

  protected activateView(view: RoutedView | null): void {
    this.entryLockVersion.set(this.vault.explicitLockVersion());
    this.returnView.set(view);
  }

  protected restoreVaultFocus(): void {
    this.returnView()?.focusAfterVaultReturn?.();
  }

  protected toggleSidebar(): void {
    this.sidebarCompact.update((compact) => !compact);
  }
}
