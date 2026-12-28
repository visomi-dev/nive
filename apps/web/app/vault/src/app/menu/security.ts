import { NgTemplateOutlet } from '@angular/common';
import { Component, afterNextRender, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Heading, Link } from '@nive/web-angular/ui';

import { WorkspaceBackLink } from '../shared/workspace-back-link';
import { VaultWorkspace } from '../db/vault-workspace';
import { hasOwnerRecoveryCopy } from '../db/vault-workspaces';
import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';
import { VaultSession } from '../shared/vault/vault-session';

@Component({
  selector: 'app-menu-security',
  imports: [WorkspaceBackLink, Heading, Link, NavigationHeading, RouterLink, NgTemplateOutlet],
  providers: vaultWorkspaceProviders('personal'),
  templateUrl: './security.html',
  styleUrl: './menu.css',
})
export class MenuSecurity {
  private readonly workspace = inject(VaultWorkspace);
  private readonly vault = inject(VaultSession);
  private readonly router = inject(Router);
  private readonly session = inject(Session);

  private readonly rendered = signal(false);
  private readonly vaultFocus = signal(false);

  private started = false;

  protected readonly settingsReady = signal(false);

  protected readonly canLock = computed(() =>
    this.vault.knownBindings().some((binding) => this.vault.canResume(binding)),
  );
  protected readonly wordsAvailable = computed(() => {
    const membership = this.workspace.privateResource.membership();
    const owner = this.session.user()?.id;

    return membership && owner
      ? hasOwnerRecoveryCopy(membership.registry, owner)
      : this.workspace.recoveryWordsAvailable();
  });
  protected readonly focusHeading = computed(() => this.vaultFocus() && !this.workspace.busy());
  protected readonly pairingParams = computed(() =>
    this.workspace.hasBinding() ? this.workspace.pairingParams() : null,
  );
  protected readonly unlockMethodsPath = computed(() => {
    if (!this.settingsReady()) {
      return null;
    }

    return this.pairingParams() ? '/vault/pairing' : '/vault/passkeys';
  });

  protected readonly unlockMethodsReturn = { workspaceReturn: '/menu/security' };

  readonly returnPending = computed(() => !this.settingsReady());
  readonly returnVault = computed(() => (this.returnPending() || this.workspace.hasBinding() ? this.workspace : null));

  focusAfterVaultReturn(): void {
    this.vaultFocus.set(true);
  }

  protected lock(): void {
    this.vaultFocus.set(false);
    this.vault.lockExplicitly();
  }

  private async detectVault(): Promise<void> {
    const lockVersion = this.vault.explicitLockVersion();

    await this.workspace.detectPersonal().catch(() => undefined);

    // Locking cancels discovery, which the unlock screen still needs.
    if (lockVersion !== this.vault.explicitLockVersion()) {
      return this.detectVault();
    }

    this.settingsReady.set(true);
  }

  private readonly initialize = afterNextRender(() => this.rendered.set(true));

  private readonly loadVault = effect(() => {
    if (!this.rendered() || this.started || this.router.currentNavigation()) {
      return;
    }

    this.started = true;
    untracked(() => void this.detectVault());
  });
}
